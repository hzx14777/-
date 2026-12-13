#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""警院统一登录平台（jingyuan-sso）

定位：五平台的统一登录门户与单点登录票据签发方。
边界（对齐《统一账号体系与uid返回规则》R1–R12）：
  * 身份只有一个来源——论坛账号；uid 由统一账号服务返回，本服务原样透传，不生成任何平台侧标识；
  * 本服务不存口令、不签发论坛会话、不写论坛库，只建自己的登录会话与一次性票据；
  * 只监听 127.0.0.1:9100，外部仅能经统一 API 网关访问；服务间接口要求 L2 五头 HMAC。
"""
import hashlib
import hmac
import json
import os
import re
import socket
import sqlite3
import string
import sys
import threading
import time
import uuid
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn
from string import Template
from urllib.parse import parse_qs, urlparse, quote

try:  # Python 3.7+ 才有 ThreadingHTTPServer，线上为 3.6.8，这里做兼容垫片
    from http.server import ThreadingHTTPServer  # noqa: F401
except ImportError:
    class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
        daemon_threads = True
        allow_reuse_address = True

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from identity_adapter import IdentityAdapter, IdentityError, canonical_query  # noqa: E402

VERSION = "1.0.0"
SERVICE = "jingyuan-sso"
GENESIS = "0" * 64
FORBIDDEN_FIELDS = ("platform_user_id", "local_user_id", "platform_uid", "sub",
                    "user_id", "openid", "unionid", "platform_id")
DEFAULT_CONFIG = "/etc/jingyuan-sso/config.json"


def now_ts():
    return int(time.time())


def fmt_ts(ts):
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts)) if ts else ""


def rand_token(nbytes=32):
    return os.urandom(nbytes).hex()


def sha256_hex(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def log(msg):
    sys.stdout.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    sys.stdout.flush()


# --------------------------------------------------------------------------- 配置
def load_config(path=None):
    path = path or os.environ.get("JY_SSO_CONFIG") or DEFAULT_CONFIG
    if not os.path.isfile(path):
        alt = os.path.join(os.path.dirname(os.path.abspath(__file__)), "config.json")
        if os.path.isfile(alt):
            path = alt
        else:
            alt2 = os.path.join(os.path.dirname(os.path.abspath(__file__)), "etc", "config.example.json")
            if os.path.isfile(alt2):
                path = alt2
            else:
                raise SystemExit("config not found: %s" % path)
    with open(path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    cfg["_path"] = path
    cfg.setdefault("listen_host", "127.0.0.1")
    cfg.setdefault("listen_port", 9100)
    cfg.setdefault("public_base", "http://127.0.0.1:9100/sso")
    cfg.setdefault("db_path", "/opt/jingyuan-sso/sso.db")
    cfg.setdefault("session_ttl", 28800)
    cfg.setdefault("ticket_ttl", 60)
    cfg.setdefault("cookie_name", "jy_sso_sid")
    cfg.setdefault("cookie_secure", False)
    cfg.setdefault("cookie_domain", "")
    cfg.setdefault("platforms", {})
    cfg.setdefault("allowed_app_keys", [])
    cfg.setdefault("login_max_fail", 10)
    cfg.setdefault("login_fail_window", 600)
    cfg.setdefault("loopback_only", True)
    if os.environ.get("JY_SSO_DB"):
        cfg["db_path"] = os.environ["JY_SSO_DB"]
    if os.environ.get("JY_SSO_PORT"):
        cfg["listen_port"] = int(os.environ["JY_SSO_PORT"])
    if os.environ.get("JY_SSO_PUBLIC_BASE"):
        cfg["public_base"] = os.environ["JY_SSO_PUBLIC_BASE"]
    return cfg


# --------------------------------------------------------------------------- 数据库
SCHEMA = """
CREATE TABLE IF NOT EXISTS sso_session (
  sid         TEXT PRIMARY KEY,
  forum_uid   TEXT NOT NULL,
  username    TEXT,
  display_name TEXT,
  role        TEXT,
  csrf        TEXT,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  revoked     INTEGER NOT NULL DEFAULT 0,
  ip          TEXT,
  ua_hash     TEXT
);
CREATE INDEX IF NOT EXISTS idx_session_uid ON sso_session(forum_uid);

CREATE TABLE IF NOT EXISTS sso_ticket (
  ticket      TEXT PRIMARY KEY,
  forum_uid   TEXT NOT NULL,
  platform    TEXT NOT NULL,
  sid         TEXT,
  redirect    TEXT,
  state       TEXT,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER,
  client_ip   TEXT
);
CREATE INDEX IF NOT EXISTS idx_ticket_exp ON sso_ticket(expires_at);

CREATE TABLE IF NOT EXISTS sso_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,
  action      TEXT NOT NULL,
  forum_uid   TEXT,
  username    TEXT,
  platform    TEXT,
  ip          TEXT,
  ua_hash     TEXT,
  result      TEXT,
  reason      TEXT,
  request_id  TEXT,
  prev_hash   TEXT,
  row_hash    TEXT
);

CREATE TABLE IF NOT EXISTS sso_login_fail (
  ip          TEXT NOT NULL,
  bucket      INTEGER NOT NULL,
  count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, bucket)
);
"""


class Store(object):
    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        d = os.path.dirname(path)
        if d and not os.path.isdir(d):
            os.makedirs(d)
        self._init()

    def conn(self):
        c = sqlite3.connect(self.path, timeout=15)
        c.row_factory = sqlite3.Row
        c.execute("PRAGMA journal_mode=WAL")
        c.execute("PRAGMA foreign_keys=ON")
        return c

    def _init(self):
        with self.conn() as c:
            c.executescript(SCHEMA)

    # ---------- 审计哈希链 ----------
    def audit(self, action, result="ok", **kw):
        with self._lock:
            c = self.conn()
            try:
                row = c.execute("SELECT row_hash FROM sso_audit ORDER BY id DESC LIMIT 1").fetchone()
                prev = row["row_hash"] if row else GENESIS
                body = {
                    "ts": kw.get("ts") or now_ts(),
                    "action": action,
                    "forum_uid": kw.get("forum_uid") or "",
                    "username": kw.get("username") or "",
                    "platform": kw.get("platform") or "",
                    "ip": kw.get("ip") or "",
                    "ua_hash": kw.get("ua_hash") or "",
                    "result": result,
                    "reason": kw.get("reason") or "",
                    "request_id": kw.get("request_id") or "",
                }
                row_hash = sha256_hex(prev + "|" + json.dumps(body, sort_keys=True, ensure_ascii=False))
                c.execute(
                    "INSERT INTO sso_audit(ts,action,forum_uid,username,platform,ip,ua_hash,result,reason,"
                    "request_id,prev_hash,row_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (body["ts"], action, body["forum_uid"], body["username"], body["platform"],
                     body["ip"], body["ua_hash"], result, body["reason"], body["request_id"],
                     prev, row_hash))
                c.commit()
                return row_hash
            finally:
                c.close()

    def verify_audit_chain(self):
        c = self.conn()
        try:
            prev = GENESIS
            n = 0
            for row in c.execute("SELECT * FROM sso_audit ORDER BY id ASC"):
                body = {
                    "ts": row["ts"], "action": row["action"], "forum_uid": row["forum_uid"] or "",
                    "username": row["username"] or "", "platform": row["platform"] or "",
                    "ip": row["ip"] or "", "ua_hash": row["ua_hash"] or "", "result": row["result"],
                    "reason": row["reason"] or "", "request_id": row["request_id"] or "",
                }
                want = sha256_hex(prev + "|" + json.dumps(body, sort_keys=True, ensure_ascii=False))
                if row["prev_hash"] != prev or row["row_hash"] != want:
                    return False, row["id"]
                prev = row["row_hash"]
                n += 1
            return True, n
        finally:
            c.close()

    # ---------- 失败计数（防口令爆破） ----------
    def fail_count(self, ip, window):
        bucket = int(now_ts() // window) * window
        c = self.conn()
        try:
            row = c.execute("SELECT count FROM sso_login_fail WHERE ip=? AND bucket=?",
                            (ip, bucket)).fetchone()
            return row["count"] if row else 0
        finally:
            c.close()

    def fail_bump(self, ip, window):
        bucket = int(now_ts() // window) * window
        with self._lock:
            c = self.conn()
            try:
                c.execute("INSERT INTO sso_login_fail(ip,bucket,count) VALUES(?,?,1) "
                          "ON CONFLICT(ip,bucket) DO UPDATE SET count=count+1", (ip, bucket))
                c.commit()
            finally:
                c.close()

    def fail_clear(self, ip):
        with self._lock:
            c = self.conn()
            try:
                c.execute("DELETE FROM sso_login_fail WHERE ip=?", (ip,))
                c.commit()
            finally:
                c.close()

    # ---------- 会话 ----------
    def session_create(self, data, ttl):
        sid = rand_token(32)
        csrf = rand_token(16)
        ts = now_ts()
        with self._lock:
            c = self.conn()
            try:
                c.execute("INSERT INTO sso_session(sid,forum_uid,username,display_name,role,csrf,"
                          "created_at,last_seen,expires_at,revoked,ip,ua_hash) VALUES(?,?,?,?,?,?,?,?,?,0,?,?)",
                          (sid, data["forum_uid"], data["username"], data["display_name"], data["role"],
                           csrf, ts, ts, ts + ttl, data.get("ip", ""), data.get("ua_hash", "")))
                c.commit()
            finally:
                c.close()
        return sid, csrf

    def session_get(self, sid, touch=True, ttl=None):
        if not sid:
            return None
        c = self.conn()
        try:
            row = c.execute("SELECT * FROM sso_session WHERE sid=?", (sid,)).fetchone()
            if not row:
                return None
            ts = now_ts()
            if row["revoked"] or row["expires_at"] <= ts:
                return None
            if touch and ttl:
                c.execute("UPDATE sso_session SET last_seen=?, expires_at=? WHERE sid=?",
                          (ts, ts + ttl, sid))
                c.commit()
            return dict(row)
        finally:
            c.close()

    def session_revoke(self, sid):
        with self._lock:
            c = self.conn()
            try:
                c.execute("UPDATE sso_session SET revoked=1 WHERE sid=?", (sid,))
                c.execute("DELETE FROM sso_ticket WHERE sid=? AND used_at IS NULL", (sid,))
                c.commit()
            finally:
                c.close()

    def session_count(self):
        c = self.conn()
        try:
            row = c.execute("SELECT COUNT(*) AS n FROM sso_session WHERE revoked=0 AND expires_at>?",
                            (now_ts(),)).fetchone()
            return row["n"]
        finally:
            c.close()

    # ---------- 票据 ----------
    def ticket_issue(self, forum_uid, platform, sid, redirect, state, ttl, ip):
        ticket = "st_" + rand_token(24)
        ts = now_ts()
        with self._lock:
            c = self.conn()
            try:
                c.execute("DELETE FROM sso_ticket WHERE expires_at < ?", (ts - 300,))
                c.execute("INSERT INTO sso_ticket(ticket,forum_uid,platform,sid,redirect,state,"
                          "created_at,expires_at,used_at,client_ip) VALUES(?,?,?,?,?,?,?,?,NULL,?)",
                          (ticket, forum_uid, platform, sid, redirect or "", state or "", ts, ts + ttl, ip))
                c.commit()
            finally:
                c.close()
        return ticket

    def ticket_consume(self, ticket, platform):
        """一次性核销：返回 (ok, forum_uid, reason)"""
        ts = now_ts()
        with self._lock:
            c = self.conn()
            try:
                row = c.execute("SELECT * FROM sso_ticket WHERE ticket=?", (ticket,)).fetchone()
                if not row:
                    return False, None, "ticket_not_found"
                if row["used_at"]:
                    return False, None, "ticket_already_used"
                if row["expires_at"] <= ts:
                    return False, None, "ticket_expired"
                if platform and row["platform"] != platform:
                    return False, None, "ticket_platform_mismatch"
                c.execute("UPDATE sso_ticket SET used_at=? WHERE ticket=? AND used_at IS NULL", (ts, ticket))
                c.commit()
                return True, row["forum_uid"], "ok"
            finally:
                c.close()

    # ---------- 统计 ----------
    def stats(self):
        c = self.conn()
        try:
            out = {}
            ts = now_ts()
            for name, sql, params in (
                ("sessions_active", "SELECT COUNT(*) n FROM sso_session WHERE revoked=0 AND expires_at>?", (ts,)),
                ("tickets_active", "SELECT COUNT(*) n FROM sso_ticket WHERE used_at IS NULL AND expires_at>?", (ts,)),
                ("audit_rows", "SELECT COUNT(*) n FROM sso_audit", ()),
            ):
                out[name] = c.execute(sql, params).fetchone()["n"]
            rows = c.execute("SELECT platform, COUNT(*) n FROM sso_audit WHERE action='ticket_issue' "
                             "GROUP BY platform ORDER BY n DESC").fetchall()
            out["tickets_by_platform"] = {r["platform"]: r["n"] for r in rows}
            return out
        finally:
            c.close()


# --------------------------------------------------------------------------- 页面
CSS = """
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
background:radial-gradient(1200px 600px at 12% -10%,#1b3f7a 0%,#0d1b34 45%,#070d18 100%);
color:#e8eefb;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:28px}
.wrap{width:100%;max-width:960px;display:grid;grid-template-columns:1fr 420px;gap:22px}
@media(max-width:860px){.wrap{grid-template-columns:1fr}}
.brand{padding:34px 30px;display:flex;flex-direction:column;justify-content:center}
.badge{display:inline-flex;align-items:center;gap:8px;font-size:12px;letter-spacing:.12em;
color:#8fb6ee;border:1px solid rgba(143,182,238,.32);border-radius:999px;padding:5px 12px;width:fit-content}
.brand h1{font-size:30px;line-height:1.35;margin:18px 0 12px;font-weight:650}
.brand p{color:#9fb2cf;font-size:14px;line-height:1.9}
.mark{width:44px;height:44px;border-radius:12px;background:linear-gradient(145deg,#2f6fd0,#1a3f7d);
display:flex;align-items:center;justify-content:center;box-shadow:0 8px 22px rgba(31,90,180,.35)}
.card{background:rgba(16,27,46,.86);border:1px solid rgba(120,160,220,.18);border-radius:18px;
padding:28px 26px;box-shadow:0 24px 60px rgba(0,0,0,.45);backdrop-filter:blur(8px)}
.card h2{font-size:19px;margin-bottom:6px;font-weight:600}
.card .sub{color:#8ea4c4;font-size:13px;margin-bottom:20px}
label{display:block;font-size:13px;color:#a9bcd8;margin:14px 0 7px}
input[type=text],input[type=password]{width:100%;height:44px;border-radius:10px;border:1px solid rgba(130,170,225,.25);
background:rgba(9,16,29,.85);color:#e8eefb;padding:0 13px;font-size:14px;outline:none;transition:.18s}
input[type=text]:focus,input[type=password]:focus{border-color:#3d7fd6;box-shadow:0 0 0 3px rgba(61,127,214,.18)}
button{width:100%;height:44px;margin-top:22px;border:none;border-radius:10px;cursor:pointer;
background:linear-gradient(135deg,#2f7ad6,#1c4f9e);color:#fff;font-size:15px;font-weight:600;letter-spacing:.02em}
button:hover{filter:brightness(1.08)}
button:disabled{opacity:.6;cursor:not-allowed}
.err{margin-top:16px;padding:11px 13px;border-radius:10px;font-size:13px;
background:rgba(190,58,58,.14);border:1px solid rgba(210,90,90,.35);color:#ffb4b4}
.ok{margin-top:16px;padding:11px 13px;border-radius:10px;font-size:13px;
background:rgba(40,150,110,.14);border:1px solid rgba(60,190,140,.32);color:#9be7c4}
.foot{margin-top:20px;font-size:12px;color:#7789a5;line-height:1.8}
.tip{margin-top:18px;font-size:12px;color:#6f829e}
/* portal */
.hero{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:18px;flex-wrap:wrap;
padding:22px 26px;background:rgba(16,27,46,.8);border:1px solid rgba(120,160,220,.18);border-radius:18px}
.hero .id{font-size:13px;color:#8ea4c4}
.hero .uid{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#8fd0ff;font-size:13px}
.hero .who{font-size:20px;font-weight:600;margin-bottom:4px}
.grid{grid-column:1/-1;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:14px}
.tile{display:block;text-decoration:none;color:inherit;padding:20px;border-radius:16px;
background:rgba(18,30,50,.9);border:1px solid rgba(120,160,220,.16);transition:.18s}
.tile:hover{border-color:rgba(90,160,240,.55);transform:translateY(-2px);background:rgba(24,40,66,.95)}
.tile .n{font-size:15px;font-weight:600;margin-bottom:6px}
.tile .d{font-size:12px;color:#8ea4c4;line-height:1.7}
.tile .k{font-family:ui-monospace,Menlo,monospace;font-size:11px;color:#5f7796}
.pill{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(70,130,220,.18);
color:#9cc2f2;margin-left:8px;vertical-align:middle}
.out{margin-top:16px;display:flex;gap:10px;flex-wrap:wrap}
.out form{margin:0}
.btn-ghost{height:36px;padding:0 16px;border-radius:9px;background:transparent;border:1px solid rgba(130,170,225,.32);
color:#a9c4e8;font-size:13px;cursor:pointer}
.btn-ghost:hover{background:rgba(80,130,200,.14)}
"""

SVG_SHIELD = ('<svg width="24" height="24" viewBox="0 0 24 24" fill="none">'
              '<path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3z" '
              'stroke="#cfe2ff" stroke-width="1.6" stroke-linejoin="round"/>'
              '<path d="M9 12l2 2 4-4.2" stroke="#cfe2ff" stroke-width="1.8" '
              'stroke-linecap="round" stroke-linejoin="round"/></svg>')

LOGIN_TMPL = Template("""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>统一登录 · 警院智慧平台</title><style>$css</style></head>
<body><div class="wrap">
  <div class="brand">
    <div class="mark">$shield</div>
    <div class="badge" style="margin-top:16px">JINGYUAN UNIFIED SIGN-ON</div>
    <h1>一个账号<br>通行全部业务系统</h1>
    <p>论坛、学习、考试、实训、广场五个平台共用论坛账号。<br>
       登录后由统一身份服务核对账号并返回论坛原有 uid，<br>
       各业务系统不再单独保存密码、不再生成第二套身份。</p>
    <div class="tip">$platform_hint</div>
  </div>
  <form class="card" method="post" action="$action" autocomplete="off">
    <h2>统一登录</h2>
    <div class="sub">$subtitle</div>
    <input type="hidden" name="csrf" value="$csrf">
    <input type="hidden" name="next" value="$next">
    <input type="hidden" name="platform" value="$platform">
    <label for="u">用户名 / 邮箱</label>
    <input id="u" name="username" type="text" placeholder="论坛用户名或邮箱" required maxlength="64">
    <label for="p">密码</label>
    <input id="p" name="password" type="password" placeholder="论坛账号密码" required maxlength="128">
    $error
    <button type="submit">登 录</button>
    <div class="foot">账号由警院论坛统一管理，本平台不保存、不修改你的密码。<br>
      登录行为将记入审计（哈希链），仅记录账号与时间，不记录密码。</div>
  </form>
</div></body></html>""")

PORTAL_TMPL = Template("""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>应用中心 · 统一登录</title><style>$css</style></head>
<body><div class="wrap">
  <div class="hero">
    <div>
      <div class="who">$display_name<span class="pill">$role</span></div>
      <div class="id">论坛 uid <span class="uid">$uid</span> · 用户名 $username · 会话至 $expires</div>
    </div>
    <div class="out">
      <form method="post" action="$base/logout">
        <input type="hidden" name="csrf" value="$csrf">
        <button class="btn-ghost" type="submit">退出登录</button>
      </form>
    </div>
  </div>
  $tiles
  <div class="hero" style="display:block">
    <div class="id">统一登录平台 v$version · 身份来源：警院论坛（只读核对）· 本页仅展示你已有权限的系统，
      点击任一系统将签发一次性票据并跳转，票据 60 秒内有效、只能用一次。</div>
  </div>
</div></body></html>""")

TILE_TMPL = Template("""<a class="tile" href="$base/authorize?platform=$key">
  <div class="n">$name</div>
  <div class="d">$desc</div>
</a>""")

ERROR_TMPL = Template("""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>$title · 统一登录</title><style>$css</style></head>
<body><div class="wrap" style="grid-template-columns:1fr;max-width:520px">
  <div class="card">
    <h2>$title</h2>
    <div class="sub">$message</div>
    <div class="foot">请求编号 $request_id</div>
    <a href="$base/login" style="display:inline-block;margin-top:20px;color:#7fb3ef;font-size:13px">返回登录</a>
  </div>
</div></body></html>""")

RECEIPT_TMPL = Template("""<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>身份已确认 · $platform_name</title><style>$css</style></head>
<body><div class="wrap" style="grid-template-columns:1fr;max-width:560px">
  <div class="card">
    <div class="mark">$shield</div>
    <h2 style="margin-top:16px">身份已确认，可以进入 $platform_name</h2>
    <div class="sub">统一登录平台已核销本次一次性票据，身份由论坛账号直接给出。</div>
    <div class="ok">论坛 uid <b>$uid</b> · $username · 角色 $role</div>
    <div class="foot" style="margin-top:18px">票据 $ticket 已核销，不可重放。$entry_html</div>
    <div class="foot">平台侧接入时，请把回调地址指向各平台 BFF 的
      <code>/sso/callback</code>，BFF 用 <code>POST /sso/svc/ticket/verify</code> 换取 uid 后再建自己的会话。</div>
  </div>
</div></body></html>""")


# --------------------------------------------------------------------------- 服务
class App(object):
    def __init__(self, cfg):
        self.cfg = cfg
        self.store = Store(cfg["db_path"])
        self.identity = IdentityAdapter(cfg.get("identity") or {}, logger=log)
        self.platforms = cfg.get("platforms") or {}
        self.allowed_app_keys = set(cfg.get("allowed_app_keys") or [])
        self.public_base = cfg["public_base"].rstrip("/")
        self.secret = (cfg.get("l2") or {}).get("app_secret") or ""
        self.l2_app_keys = dict((cfg.get("l2") or {}).get("app_keys") or {})
        if self.secret:
            self.l2_app_keys.setdefault("__default__", self.secret)

    # ---- 工具 ----
    def enabled_platforms(self):
        return [(k, v) for k, v in self.platforms.items() if v.get("enabled", True)]

    def platform_name(self, key):
        return (self.platforms.get(key) or {}).get("name") or key

    def envelope(self, code, message, data=None):
        return {"code": code, "message": message, "data": data if data is not None else {}}

    def verify_l2(self, headers, method, path, raw_body, query=""):
        """L2 五头 HMAC 校验；返回 (ok, app_key, reason)"""
        app_key = headers.get("X-App-Key") or headers.get("X-Client-Id") or ""
        ts = headers.get("X-Timestamp") or ""
        nonce = headers.get("X-Nonce") or ""
        sign = headers.get("X-Signature") or ""
        alg = (headers.get("X-Sign-Alg") or headers.get("X-Alg") or "HMAC-SHA256").upper()
        if not app_key or not ts or not nonce or not sign:
            return False, app_key, "l2_headers_missing"
        if alg not in ("HMAC-SHA256", "HMAC_SHA256"):
            return False, app_key, "l2_alg_unsupported"
        try:
            drift = abs(now_ts() - int(ts))
        except ValueError:
            return False, app_key, "l2_timestamp_invalid"
        if drift > 300:
            return False, app_key, "l2_timestamp_out_of_window"
        if self.allowed_app_keys and app_key not in self.allowed_app_keys:
            return False, app_key, "app_key_not_allowed"
        secret = self.l2_app_keys.get(app_key)
        if not secret:
            return False, app_key, "app_key_unknown"
        rows = [app_key, ts, nonce, method.upper(), path, canonical_query(query), sha256_hex(raw_body or b"")]
        want = hmac.new(secret.encode("utf-8"), "\n".join(rows).encode("utf-8"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(want, sign):
            return False, app_key, "l2_signature_mismatch"
        return True, app_key, "ok"

    def client_ip(self, handler):
        # 只信任网关注入的 X-Forwarded-For 首段；直连回环时用 peer
        xff = handler.headers.get("X-Forwarded-For") or ""
        if xff:
            return xff.split(",")[0].strip()
        return handler.client_address[0]

    def ua_hash(self, handler):
        return sha256_hex(handler.headers.get("User-Agent") or "")[:16]


BOOL_FALSE = (False, 0, "0", "false", "False", "FALSE", "", None)


def parse_body(handler, raw):
    ctype = (handler.headers.get("Content-Type") or "").lower()
    if "application/json" in ctype:
        if not raw:
            return {}
        try:
            data = json.loads(raw.decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except ValueError:
            return None
    try:
        parsed = parse_qs(raw.decode("utf-8"), keep_blank_values=True)
        return {k: v[0] for k, v in parsed.items()}
    except Exception:  # noqa: BLE001
        return None


class Handler(BaseHTTPRequestHandler):
    server_version = "jingyuan-sso/" + VERSION
    protocol_version = "HTTP/1.1"

    app = None  # 由 main 注入

    # ---------- 基础 ----------
    def log_message(self, fmt, *args):
        log(" [http] %s %s" % (self.client_address[0], fmt % args))

    def _send(self, code, body, ctype="application/json; charset=utf-8", extra=None, cookies=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False)
        raw = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "no-store")
        for c in (cookies or []):
            self.send_header("Set-Cookie", c)
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(raw)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _redirect(self, location, cookies=None):
        self.send_response(302)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        for c in (cookies or []):
            self.send_header("Set-Cookie", c)
        self.end_headers()

    def _cookie(self, name, value, max_age=0, path="/", http_only=True, same_site="Lax"):
        parts = ["%s=%s" % (name, value), "Path=%s" % path, "SameSite=%s" % same_site]
        if max_age:
            parts.append("Max-Age=%d" % max_age)
        if http_only:
            parts.append("HttpOnly")
        if self.app.cfg.get("cookie_secure"):
            parts.append("Secure")
        dom = self.app.cfg.get("cookie_domain")
        if dom:
            parts.append("Domain=%s" % dom)
        return "; ".join(parts)

    def _cookies(self):
        raw = self.headers.get("Cookie") or ""
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:  # noqa: BLE001
            return {}
        return {k: v.value for k, v in jar.items()}

    def _sid(self):
        return self._cookies().get(self.app.cfg["cookie_name"])

    def _session(self, touch=True):
        return self.app.store.session_get(self._sid(), touch=touch,
                                          ttl=self.app.cfg["session_ttl"])

    def _path(self):
        p = urlparse(self.path).path
        base = urlparse(self.app.public_base).path.rstrip("/")
        if base and p.startswith(base + "/"):
            p = p[len(base):]
        elif base and p == base:
            p = "/"
        return p or "/"

    def _query(self):
        return urlparse(self.path).query

    def _safe_next(self, nxt):
        if not nxt:
            return ""
        if nxt.startswith("//") or nxt.startswith("http://") or nxt.startswith("https://"):
            return ""
        return nxt if nxt.startswith("/") else ""

    # ---------- 路由 ----------
    def do_GET(self):
        try:
            self._route("GET")
        except Exception as exc:  # noqa: BLE001
            log("[error] GET %s: %r" % (self.path, exc))
            self._send(500, self.app.envelope(50000, "服务内部错误"))

    def do_POST(self):
        try:
            self._route("POST")
        except Exception as exc:  # noqa: BLE001
            log("[error] POST %s: %r" % (self.path, exc))
            self._send(500, self.app.envelope(50000, "服务内部错误"))

    def _route(self, method):
        path = self._path()
        if path == "/healthz":
            return self._healthz()
        if path in ("/", ""):
            return self._redirect(self.app.public_base + "/portal" if self._session(False)
                                  else self.app.public_base + "/login")
        if path == "/login":
            return self._login_page() if method == "GET" else self._login_submit()
        if path == "/api/login":
            return self._api_login()
        if path == "/portal":
            return self._portal()
        if path == "/api/me":
            return self._api_me()
        if path == "/api/platforms":
            return self._api_platforms()
        if path == "/authorize":
            return self._authorize()
        if path == "/receipt":
            return self._receipt()
        if path == "/logout":
            return self._logout()
        if path == "/svc/ticket/verify":
            return self._svc_ticket_verify()
        if path == "/svc/session/introspect":
            return self._svc_introspect()
        if path == "/api/audit":
            return self._api_audit()
        if path == "/api/stats":
            return self._api_stats()
        return self._send(404, self.app.envelope(40400, "接口不存在"))

    # ---------- 健康检查 ----------
    def _healthz(self):
        ok, n = self.app.store.verify_audit_chain()
        self._send(200, {
            "status": "UP" if ok else "DEGRADED",
            "service": SERVICE, "version": VERSION,
            "audit_chain": "ok" if ok else "broken@%s" % n,
            "sessions_active": self.app.store.session_count(),
            "time": fmt_ts(now_ts()),
        })

    # ---------- 登录页 ----------
    def _login_page(self):
        sid = self._sid()
        sess = self._session(False)
        q = parse_qs(self._query())
        nxt = self._safe_next((q.get("next") or [""])[0])
        platform = (q.get("platform") or [""])[0]
        if sess:
            target = nxt or (self.app.public_base + "/portal")
            return self._redirect(target)
        pre = self._cookies().get("sso_pre") or rand_token(16)
        hint = ("正在登录：%s" % self.app.platform_name(platform)) if platform else \
            "五个业务系统已接入统一登录，登录一次即可直达。"
        html = LOGIN_TMPL.substitute(
            css=CSS, shield=SVG_SHIELD, action=self.app.public_base + "/login",
            subtitle="使用你的论坛账号登录", csrf=pre, next=nxt, platform=platform,
            platform_hint=hint, error="", base=self.app.public_base)
        self._send(200, html, "text/html; charset=utf-8",
                   cookies=[self._cookie("sso_pre", pre, max_age=600)])

    def _login_submit(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        form = parse_body(self, raw) or {}
        nxt = self._safe_next(form.get("next"))
        platform = (form.get("platform") or "").strip() or "forum"
        username = (form.get("username") or "").strip()
        password = form.get("password") or ""
        csrf = form.get("csrf") or ""
        pre = self._cookies().get("sso_pre") or ""
        if not pre or csrf != pre:
            return self._login_error("页面已过期", "请刷新页面后重新登录。", platform, nxt, 40309)
        return self._do_login(username, password, platform, nxt, html_mode=True)

    def _login_error(self, title, message, platform=None, nxt="", code=40104):
        html = ERROR_TMPL.substitute(title=title, message=message, css=CSS,
                                     base=self.app.public_base, request_id=uuid.uuid4().hex[:16])
        self._send(401 if code == 40104 else 403, html, "text/html; charset=utf-8")

    def _api_login(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if len(raw) > 65536:
            return self._send(413, self.app.envelope(40001, "请求体超 64KB"))
        body = parse_body(self, raw)
        if body is None:
            return self._send(400, self.app.envelope(40001, "请求体不是合法 JSON"))
        bad = [k for k in body if k in FORBIDDEN_FIELDS]
        if bad:
            self.app.store.audit("api_login_reject", result="reject", reason="forbidden_field:" + ",".join(bad),
                                 ip=self.app.client_ip(self), ua_hash=self.app.ua_hash(self),
                                 request_id=uuid.uuid4().hex)
            return self._send(400, self.app.envelope(
                40001, "禁止携带平台侧独立标识字段：%s" % ", ".join(sorted(bad)),
                {"uid": None, "forum_uid": None, "uid_source": "", "platform_user_id": None,
                 "platform_id_generated": False, "reason": "forbidden_platform_id_field"}))
        username = (body.get("username") or "").strip()
        password = body.get("password") or ""
        platform = (body.get("platform") or "forum").strip() or "forum"
        return self._do_login(username, password, platform, "", html_mode=False)

    def _do_login(self, username, password, platform, nxt, html_mode):
        ip = self.app.client_ip(self)
        ua = self.app.ua_hash(self)
        rid = uuid.uuid4().hex
        cfg = self.app.cfg
        window = int(cfg["login_fail_window"])

        def fail(reason, http=401, code=40104, message="账号确认失败"):
            self.app.store.fail_bump(ip, window)
            self.app.store.audit("login", result="fail", username=username, platform=platform,
                                 ip=ip, ua_hash=ua, reason=reason, request_id=rid)
            if html_mode:
                return self._login_error("登录失败", "用户名或密码不正确，请重试。", platform, nxt, code)
            return self._send(http, self.app.envelope(
                code, message,
                {"uid": None, "forum_uid": None, "uid_source": "", "platform": platform,
                 "platform_user_id": None, "platform_id_generated": False,
                 "reason": "invalid_credentials", "request_id": rid}))

        if self.app.store.fail_count(ip, window) >= int(cfg["login_max_fail"]):
            self.app.store.audit("login", result="reject", username=username, platform=platform,
                                 ip=ip, ua_hash=ua, reason="rate_limited", request_id=rid)
            if html_mode:
                return self._login_error("尝试次数过多", "请稍后再试，或联系管理员。", platform, nxt, 42900)
            return self._send(429, self.app.envelope(42900, "登录尝试过于频繁", {"uid": None, "forum_uid": None}))

        if not username or not password:
            return fail("empty_credentials")

        try:
            data = self.app.identity.login(platform, username, password)
        except IdentityError as exc:
            # R7：账号不存在与密码错使用同一 reason；不回传区别
            reason = exc.reason if exc.reason in ("identity_unreachable", "identity_bad_response",
                                                  "uid_trace_mismatch", "identity_uid_invalid",
                                                  "uid_mapping_missing") else "invalid_credentials"
            http = 502 if reason.startswith("identity_") or reason in ("uid_trace_mismatch",
                                                                      "uid_mapping_missing") else 401
            code = {"identity_unreachable": 50200, "identity_bad_response": 50200,
                    "uid_trace_mismatch": 50002, "uid_mapping_missing": 50001}.get(reason, 40104)
            self.app.store.audit("login", result="fail", username=username, platform=platform,
                                 ip=ip, ua_hash=ua, reason=reason, request_id=rid)
            if html_mode:
                msg = "身份服务暂时不可用，请稍后重试。" if http == 502 else "用户名或密码不正确，请重试。"
                return self._login_error("登录失败" if http != 502 else "服务暂不可用", msg, platform, nxt, code)
            return self._send(http, self.app.envelope(
                code, "账号确认失败" if http != 502 else "身份中心不可用",
                {"uid": None, "forum_uid": None, "uid_source": "", "platform": platform,
                 "platform_user_id": None, "platform_id_generated": False,
                 "reason": reason, "request_id": rid}))

        if data.get("account_status") not in ("active", ""):
            return fail("account_" + str(data.get("account_status")))

        sid, csrf = self.app.store.session_create(
            {"forum_uid": data["forum_uid"], "username": data["username"],
             "display_name": data["display_name"], "role": data["role"],
             "ip": ip, "ua_hash": ua}, int(cfg["session_ttl"]))
        self.app.store.fail_clear(ip)
        self.app.store.audit("login", result="ok", forum_uid=data["forum_uid"], username=data["username"],
                             platform=platform, ip=ip, ua_hash=ua, reason="ok", request_id=rid)

        cookie = self._cookie(cfg["cookie_name"], sid, max_age=int(cfg["session_ttl"]))
        if html_mode:
            target = nxt or (self.app.public_base + "/portal")
            return self._redirect(target, cookies=[cookie])

        payload = {
            "uid": data["uid"], "forum_uid": data["forum_uid"], "uid_source": "forum",
            "platform": platform, "username": data["username"],
            "display_name": data["display_name"], "role": data["role"],
            "account_status": data["account_status"], "account_source": data["account_source"],
            "platform_user_id": None, "platform_id_generated": False,
            "requires_remediation": data["requires_remediation"],
            "request_id": data["request_id"] or rid, "issued_at": data["issued_at"],
            "session_expires_at": fmt_ts(now_ts() + int(cfg["session_ttl"])),
        }
        return self._send(200, self.app.envelope(200, "ok", payload), cookies=[cookie])

    # ---------- 门户 ----------
    def _portal(self):
        sess = self._session()
        if not sess:
            return self._redirect(self.app.public_base + "/login?next=" +
                                  quote(self.app.public_base + "/portal"))
        tiles = []
        for key, meta in self.app.enabled_platforms():
            tiles.append(TILE_TMPL.substitute(base=self.app.public_base, key=key,
                                              name=meta.get("name") or key,
                                              desc=meta.get("desc") or ""))
        html = PORTAL_TMPL.substitute(
            css=CSS, display_name=sess["display_name"] or sess["username"], role=sess["role"] or "user",
            uid=sess["forum_uid"], username=sess["username"], expires=fmt_ts(sess["expires_at"]),
            csrf=sess["csrf"], base=self.app.public_base, tiles="".join(tiles), version=VERSION)
        self._send(200, html, "text/html; charset=utf-8")

    def _api_me(self):
        sess = self._session()
        if not sess:
            return self._send(401, self.app.envelope(
                40101, "未登录", {"uid": None, "forum_uid": None, "login_required": True}))
        return self._send(200, self.app.envelope(200, "ok", {
            "uid": sess["forum_uid"], "forum_uid": sess["forum_uid"], "uid_source": "forum",
            "username": sess["username"], "display_name": sess["display_name"], "role": sess["role"],
            "platform_user_id": None, "platform_id_generated": False,
            "session_created_at": fmt_ts(sess["created_at"]),
            "session_expires_at": fmt_ts(sess["expires_at"]),
        }))

    def _api_platforms(self):
        data = [{"key": k, "name": v.get("name") or k, "desc": v.get("desc") or "",
                 "enabled": v.get("enabled", True)} for k, v in self.app.platforms.items()]
        self._send(200, self.app.envelope(200, "ok", {"platforms": data}))

    def _authorize(self):
        q = parse_qs(self._query())
        platform = (q.get("platform") or [""])[0]
        state = (q.get("state") or [""])[0]
        nxt = self._safe_next((q.get("next") or [""])[0])
        if platform not in self.app.platforms or not self.app.platforms[platform].get("enabled", True):
            return self._send(400, ERROR_TMPL.substitute(
                title="未接入的系统", message="该业务系统尚未接入统一登录，请联系管理员。",
                css=CSS, base=self.app.public_base, request_id=uuid.uuid4().hex[:16]),
                "text/html; charset=utf-8")
        sess = self._session()
        if not sess:
            back = self.app.public_base + "/authorize?platform=" + quote(platform)
            if state:
                back += "&state=" + quote(state)
            return self._redirect(self.app.public_base + "/login?next=" + quote(back))
        ip = self.app.client_ip(self)
        ticket = self.app.store.ticket_issue(sess["forum_uid"], platform, sess["sid"], nxt, state,
                                             int(self.app.cfg["ticket_ttl"]), ip)
        self.app.store.audit("ticket_issue", result="ok", forum_uid=sess["forum_uid"],
                             username=sess["username"], platform=platform, ip=ip,
                             ua_hash=self.app.ua_hash(self), reason="ok",
                             request_id=uuid.uuid4().hex)
        cb = self.app.platforms[platform].get("callback") or ""
        if not cb:
            # 平台侧回调未就绪时，落到统一登录平台的票据回执页（同时作为接入参考实现）
            return self._redirect("%s/receipt?platform=%s&ticket=%s" %
                                  (self.app.public_base, quote(platform), quote(ticket)))
        sep = "&" if "?" in cb else "?"
        url = "%s%sticket=%s" % (cb, sep, quote(ticket))
        if state:
            url += "&state=" + quote(state)
        return self._redirect(url)

    def _receipt(self):
        q = parse_qs(self._query())
        platform = (q.get("platform") or [""])[0]
        ticket = (q.get("ticket") or [""])[0]
        ok, uid, reason = self.app.store.ticket_consume(ticket, platform)
        rid = uuid.uuid4().hex
        if not ok:
            self.app.store.audit("ticket_redeem", result="fail", platform=platform,
                                 ip=self.app.client_ip(self), reason=reason, request_id=rid)
            return self._send(401, ERROR_TMPL.substitute(
                title="票据无效或已过期", message="请返回应用中心重新进入该业务系统。",
                css=CSS, base=self.app.public_base, request_id=rid), "text/html; charset=utf-8")
        sess = self._session(False)
        entry = self.app.platforms.get(platform, {}).get("entry") or ""
        entry_html = ('<a href="%s" style="color:#7fb3ef">进入 %s</a>' % (entry, self.app.platform_name(platform))
                      if entry else '该业务系统当前未提供网页入口（接入桩阶段）。')
        self.app.store.audit("ticket_redeem", result="ok", forum_uid=uid, platform=platform,
                             ip=self.app.client_ip(self), reason="ok", request_id=rid)
        html = RECEIPT_TMPL.substitute(
            css=CSS, shield=SVG_SHIELD, platform_name=self.app.platform_name(platform),
            uid=uid, username=(sess or {}).get("username", ""), role=(sess or {}).get("role", ""),
            ticket=(ticket[:12] + "…"), entry_html=entry_html)
        self._send(200, html, "text/html; charset=utf-8")

    # ---------- 登出 ----------
    def _logout(self):
        sess = self._session(False)
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        form = parse_body(self, raw) or {}
        if sess and form.get("csrf") and form.get("csrf") != sess["csrf"]:
            return self._send(403, self.app.envelope(40309, "CSRF 校验失败"))
        if sess:
            self.app.store.session_revoke(sess["sid"])
            self.app.store.audit("logout", result="ok", forum_uid=sess["forum_uid"],
                                 username=sess["username"], ip=self.app.client_ip(self),
                                 ua_hash=self.app.ua_hash(self), reason="ok",
                                 request_id=uuid.uuid4().hex)
        cookie = self._cookie(self.app.cfg["cookie_name"], "", max_age=1)
        if "application/json" in (self.headers.get("Accept") or ""):
            return self._send(200, self.app.envelope(200, "已退出登录", {"logged_out": True}),
                              cookies=[cookie])
        return self._redirect(self.app.public_base + "/login", cookies=[cookie])

    # ---------- 服务间接口（L2） ----------
    def _require_l2(self, raw):
        # 签名串里的 path 必须与调用方看到的公网路径一致（网关与平台侧同口径），
        # 因此这里用原始请求路径，不用剥掉 /sso 前缀后的内部路径。
        raw_path = urlparse(self.path).path
        ok, app_key, reason = self.app.verify_l2(self.headers, self.command, raw_path, raw, self._query())
        if not ok:
            self.app.store.audit("svc_reject", result="reject", platform=self._path(), ip=self.app.client_ip(self),
                                 ua_hash=self.app.ua_hash(self), reason=reason, request_id=uuid.uuid4().hex)
            self._send(403, self.app.envelope(40303, "签名校验失败", {"reason": reason}))
            return None
        return app_key

    def _svc_ticket_verify(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if len(raw) > 65536:
            return self._send(413, self.app.envelope(40001, "请求体超 64KB"))
        if self._require_l2(raw) is None:
            return
        body = parse_body(self, raw)
        if body is None:
            return self._send(400, self.app.envelope(40001, "请求体不是合法 JSON"))
        bad = [k for k in body if k in FORBIDDEN_FIELDS]
        if bad:
            return self._send(400, self.app.envelope(40001, "禁止携带平台侧独立标识字段：%s" % ", ".join(bad)))
        ticket = (body.get("ticket") or "").strip()
        platform = (body.get("platform") or "").strip()
        rid = uuid.uuid4().hex
        ok, uid, reason = self.app.store.ticket_consume(ticket, platform)
        if not ok:
            self.app.store.audit("ticket_verify", result="fail", platform=platform,
                                 ip=self.app.client_ip(self), reason=reason, request_id=rid)
            return self._send(401, self.app.envelope(40105, "票据无效", {
                "uid": None, "forum_uid": None, "platform_user_id": None,
                "platform_id_generated": False, "reason": reason, "request_id": rid}))
        self.app.store.audit("ticket_verify", result="ok", forum_uid=uid, platform=platform,
                             ip=self.app.client_ip(self), reason="ok", request_id=rid)
        self._send(200, self.app.envelope(200, "ok", {
            "uid": uid, "forum_uid": uid, "uid_source": "forum", "platform": platform,
            "platform_user_id": None, "platform_id_generated": False,
            "verified_at": fmt_ts(now_ts()), "request_id": rid}))

    def _svc_introspect(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self._require_l2(raw) is None:
            return
        body = parse_body(self, raw) or {}
        sess = self.app.store.session_get((body.get("sid") or "").strip(), touch=False)
        if not sess:
            return self._send(200, self.app.envelope(200, "ok", {"active": False}))
        self._send(200, self.app.envelope(200, "ok", {
            "active": True, "uid": sess["forum_uid"], "forum_uid": sess["forum_uid"],
            "username": sess["username"], "role": sess["role"],
            "expires_at": fmt_ts(sess["expires_at"]), "platform_user_id": None}))

    # ---------- 管理 ----------
    def _admin_ok(self):
        sess = self._session(False)
        return bool(sess and sess["role"] == "admin")

    def _api_audit(self):
        if not self._admin_ok():
            return self._send(403, self.app.envelope(40304, "需要管理员会话"))
        q = parse_qs(self._query())
        limit = min(int((q.get("limit") or ["50"])[0] or 50), 500)
        c = self.app.store.conn()
        try:
            rows = c.execute("SELECT id,ts,action,forum_uid,username,platform,result,reason,request_id,"
                             "prev_hash,row_hash FROM sso_audit ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        finally:
            c.close()
        ok, n = self.app.store.verify_audit_chain()
        self._send(200, self.app.envelope(200, "ok", {
            "chain_ok": ok, "rows": n,
            "items": [dict(r) for r in rows]}))

    def _api_stats(self):
        if not self._admin_ok():
            return self._send(403, self.app.envelope(40304, "需要管理员会话"))
        ok, n = self.app.store.verify_audit_chain()
        data = self.app.store.stats()
        data["audit_chain_ok"] = ok
        data["audit_rows_verified"] = n
        data["platforms"] = [k for k, _ in self.app.enabled_platforms()]
        self._send(200, self.app.envelope(200, "ok", data))


def main():
    cfg = load_config()
    Handler.app = App(cfg)
    host = cfg["listen_host"]
    port = int(cfg["listen_port"])
    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    log("== %s v%s listening on %s:%d (public %s)" % (SERVICE, VERSION, host, port, cfg["public_base"]))
    log("   platforms: %s" % ", ".join(k for k, _ in Handler.app.enabled_platforms()))
    log("   identity : %s  strategy=%s" % (Handler.app.identity.base,
                                           (cfg.get("identity") or {}).get("strategy") or "auto"))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("stopping")
        srv.shutdown()


if __name__ == "__main__":
    main()
