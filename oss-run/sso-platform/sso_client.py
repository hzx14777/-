#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一登录平台 · 平台侧接入 SDK（各业务系统 BFF 直接用）

三条链路，一条身份：

  1) 单点登录（推荐）：用户点门户 → /sso/authorize 302 到本平台 /sso/callback?ticket=xxx
     → BFF 调 verify_ticket(ticket, platform) 拿 forum_uid → 建本平台自己的会话
  2) 平台自带登录页：BFF 收账号口令后调 login(username, password, platform) 拿 forum_uid
     —— 只做「确认 + 返回原 uid」，平台不得落库口令、不得建新身份
  3) 会话自省：introspect(sid) 查统一登录平台的会话是否仍有效

所有调用都用本平台的 AppKey/AppSecret 做 L2 五头 HMAC，密钥从 0600 配置或环境注入，
源码里不出现真实密钥。

命令行自测：
  JY_APP_PID=jy-exam-svc JY_APP_SECRET=*** python3 sso_client.py verify st_xxx exam
  JY_APP_PID=jy-exam-svc JY_APP_SECRET=*** python3 sso_client.py login admin 12345678 exam
"""
import hashlib
import hmac
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

SSO_BASE = os.environ.get("JY_SSO_BASE", "http://8.138.246.181/sso").rstrip("/")
APP_KEY = os.environ.get("JY_APP_PID", "")
APP_SECRET = os.environ.get("JY_APP_SECRET", "")
TIMEOUT = float(os.environ.get("JY_SSO_TIMEOUT", "6"))


class SSOError(Exception):
    def __init__(self, code, message, reason=""):
        Exception.__init__(self, message)
        self.code = code
        self.message = message
        self.reason = reason


def _sha256(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data or b"").hexdigest()


def _canonical_query(query):
    pairs = urllib.parse.parse_qsl(query or "", keep_blank_values=True)
    pairs.sort(key=lambda kv: (kv[0], kv[1]))
    return "&".join("%s=%s" % (urllib.parse.quote_plus(k), urllib.parse.quote_plus(v)) for k, v in pairs)


def _l2_headers(method, path, body, query=""):
    if not APP_KEY or not APP_SECRET:
        raise SSOError(40303, "缺少平台凭据：请注入 JY_APP_PID / JY_APP_SECRET", "missing_credentials")
    ts = str(int(time.time()))
    nonce = _sha256(os.urandom(16))[:24]
    rows = [APP_KEY, ts, nonce, method.upper(), path, _canonical_query(query), _sha256(body)]
    sign = hmac.new(APP_SECRET.encode("utf-8"), "\n".join(rows).encode("utf-8"), hashlib.sha256).hexdigest()
    return {"X-App-Key": APP_KEY, "X-Timestamp": ts, "X-Nonce": nonce,
            "X-Sign-Alg": "HMAC-SHA256", "X-Signature": sign}


def _request(method, path, body_obj=None, signed=False):
    raw = b""
    headers = {}
    if body_obj is not None:
        raw = json.dumps(body_obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        headers["Content-Type"] = "application/json"
    url = SSO_BASE + path
    if signed:
        headers.update(_l2_headers(method, urllib.parse.urlparse(url).path, raw,
                                   urllib.parse.urlparse(url).query))
    req = urllib.request.Request(url, data=raw if method != "GET" else None, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return resp.getcode(), json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        text = exc.read().decode("utf-8", "replace")
        try:
            payload = json.loads(text)
        except ValueError:
            payload = {"code": exc.code, "message": text[:200], "data": {}}
        if method == "GET" and exc.code in (401, 403):
            raise SSOError(exc.code, payload.get("message", ""), (payload.get("data") or {}).get("reason", ""))
        return exc.code, payload
    except urllib.error.URLError as exc:
        raise SSOError(50200, "统一登录平台不可达：%s" % exc.reason, "sso_unreachable")


# --------------------------------------------------------------------------- 对外 API
def login(username, password, platform):
    """账号口令登录，返回 forum_uid（原值，不生成任何平台侧标识）。失败抛 SSOError。"""
    code, payload = _request("POST", "/api/login",
                             {"username": username, "password": password, "platform": platform})
    data = (payload or {}).get("data") or {}
    if code != 200 or not data.get("uid"):
        raise SSOError(code, payload.get("message", "账号确认失败"), data.get("reason", "invalid_credentials"))
    return data


def verify_ticket(ticket, platform):
    """核销一次性票据，返回 {"uid","forum_uid","platform",...}。票据无效抛 SSOError。"""
    code, payload = _request("POST", "/svc/ticket/verify",
                             {"ticket": ticket, "platform": platform}, signed=True)
    data = (payload or {}).get("data") or {}
    if code != 200 or not data.get("uid"):
        raise SSOError(code, payload.get("message", "票据无效"), data.get("reason", "ticket_invalid"))
    return data


def introspect(sid):
    """查询统一登录平台的会话是否有效。"""
    code, payload = _request("POST", "/svc/session/introspect", {"sid": sid}, signed=True)
    return (payload or {}).get("data") or {"active": False}


def login_url(platform, next_path="", state=""):
    """拼本平台登录跳转地址（用户浏览器直接 302 过去）。"""
    q = "platform=" + urllib.parse.quote(platform)
    if next_path:
        q += "&next=" + urllib.parse.quote(next_path)
    if state:
        q += "&state=" + urllib.parse.quote(state)
    return SSO_BASE + "/login?" + q


def authorize_url(platform, state=""):
    """已登录用户换票据：302 到平台自己的 callback（由 /sso/authorize 完成）。"""
    q = "platform=" + urllib.parse.quote(platform)
    if state:
        q += "&state=" + urllib.parse.quote(state)
    return SSO_BASE + "/authorize?" + q


def callback_handler(ticket, platform, session_factory=None):
    """给 BFF 用的最小回调处理：核销票据 → 返回 uid 与建会话所需的资料。"""
    data = verify_ticket(ticket, platform)
    result = {"uid": data["uid"], "forum_uid": data["forum_uid"], "platform": platform}
    if session_factory:
        result["session"] = session_factory(result["uid"])
    return result


# --------------------------------------------------------------------------- CLI
def _main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    action = argv[1]
    try:
        if action == "verify":
            print(json.dumps(verify_ticket(argv[2], argv[3] if len(argv) > 3 else "exam"),
                             ensure_ascii=False, indent=2))
        elif action == "login":
            print(json.dumps(login(argv[2], argv[3], argv[4] if len(argv) > 4 else "exam"),
                             ensure_ascii=False, indent=2))
        elif action == "introspect":
            print(json.dumps(introspect(argv[2]), ensure_ascii=False, indent=2))
        elif action == "url":
            print(login_url(argv[2]))
        else:
            print("unknown action: %s" % action)
            return 2
    except SSOError as exc:
        print(json.dumps({"error": exc.message, "code": exc.code, "reason": exc.reason}, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
