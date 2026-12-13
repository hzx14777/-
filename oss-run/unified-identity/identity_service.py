"""统一账号服务 jingyuan-identity（本地等价实现）· 127.0.0.1:9099

定位：论坛是唯一身份中心，本服务只做「确认 + 交叉核验 + 建会话依据 + 返回原 uid」。
不保存口令、不签发凭证、不生成任何平台侧独立标识。

四道闸（缺一即 403 / 40303）：
  ① 回环对端  ② AppKey 白名单  ③ ±300s 时间窗  ④ 七头内部签名
"""
from __future__ import annotations

import json
import sqlite3
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, unquote, urlparse
from urllib.request import Request, urlopen

from config import app_platform_map, app_secret_map, load_config, load_secrets
from signing import (TRUSTED_HEADERS, const_eq, internal_sign, new_request_id,
                     now_str, sha256_hex)
import store

PLATFORM_ID_BLACKLIST = {
    "platform_user_id", "local_user_id", "platform_uid", "sub", "user_id", "openid",
    "platform_id", "local_uid", "external_id",
}

UID_RULES = [
    ("R1", "唯一身份键", "forum_uid = 论坛 answer.db.user.id 的十进制字符串（如 \"1\"、\"7\"）"),
    ("R2", "原样返回", "不加前缀、不补零、不哈希、不加密、不映射、不重新编号；其他平台登录直接得到该账号原有 uid"),
    ("R3", "禁止平台侧独立标识", "不生成 platform_user_id/local_user_id/platform_uid/sub/user_id/openid；"
                              "platform_user_id 恒为 null，platform_id_generated 恒为 false；入参出现即 400"),
    ("R4", "稳定与幂等", "同一账号在 forum/learning/exam/workshop/plaza 五平台、用户名或邮箱、任意次登录，uid 完全相同"),
    ("R5", "不可变不复用", "forum_uid 不允许 UPDATE；注销后保留占位，号段登记防复用"),
    ("R6", "成功响应字段", "只含 uid/forum_uid、uid_source、基础资料、角色、状态、request_id、issued_at；platform_user_id=null"),
    ("R7", "失败响应", "一律 uid=null、forum_uid=null；账号不存在与密码错同用 reason=invalid_credentials，防枚举"),
    ("R8", "交叉核验", "论坛返回 uid 必须已登记且 source_row_id 一致，否则阻断并告警；论坛新增账号先自动补映射再返回"),
    ("R9", "业务数据绑定", "每条业务数据必须携带 forum_uid，外键指向映射表；不得为空/改绑/删除仍被引用行"),
    ("R10", "平台属性", "业务权限/属性按 (platform, forum_uid) 存储，不建本地账号、不存密码"),
    ("R11", "可追溯", "每次登录写 login_audit，每次映射/业务变更写 identity_audit，均为 SHA256 哈希链"),
    ("R12", "权限边界", "只监听 127.0.0.1:9099，外部只能经网关，四道闸校验"),
]


class IdentityHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "jingyuan-identity/1.0"

    cfg = load_config()
    secrets_data = load_secrets(cfg)
    app_secrets = app_secret_map(secrets_data)
    app_platforms = app_platform_map(secrets_data)

    def log_message(self, fmt, *args):
        sys.stderr.write("[identity] %s %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------------ 基础
    def _send(self, status: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _ok(self, data):
        self._send(200, {"code": 200, "message": "ok", "data": data})

    def _err(self, status: int, code: int, message: str, data=None):
        self._send(status, {"code": code, "message": message, "data": data})

    # ------------------------------------------------------------------ 四道闸
    def _gate(self) -> bool:
        if self.client_address[0] not in ("127.0.0.1", "::1"):
            self._err(403, 40303, "非回环对端，拒绝直连", None)
            return False

        app_key = self.headers.get("X-App-Key", "")
        if not app_key or app_key not in self.app_secrets:
            self._err(403, 40303, "AppKey 不在白名单", None)
            return False

        ts = self.headers.get("X-Timestamp", "")
        try:
            import time
            skew = abs(int(time.time()) - int(ts))
        except ValueError:
            self._err(403, 40303, "时间戳非法", None)
            return False
        if skew > int(self.cfg["internal_time_window"]):
            self._err(403, 40303, f"时间戳超出 ±{self.cfg['internal_time_window']}s 时间窗", None)
            return False

        values = [self.headers.get(h, "") for h in TRUSTED_HEADERS]
        expect = internal_sign(self.secrets_data["internal_forum_secret"], values)
        if not const_eq(expect, self.headers.get("X-Internal-Sign", "")):
            self._err(403, 40303, "七头内部签名校验失败", None)
            return False
        return True

    def _body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        return self.rfile.read(length) if length > 0 else b""

    @staticmethod
    def _reject_platform_id(payload) -> str | None:
        """R3：入参出现平台侧独立标识字段一律拒绝（递归检查）。"""
        def walk(node):
            if isinstance(node, dict):
                for k, v in node.items():
                    if k.lower() in PLATFORM_ID_BLACKLIST:
                        return k
                    hit = walk(v)
                    if hit:
                        return hit
            elif isinstance(node, list):
                for item in node:
                    hit = walk(item)
                    if hit:
                        return hit
            return None
        return walk(payload)

    # ------------------------------------------------------------------ 论坛调用
    def _forum_call(self, method: str, path: str, body: bytes | None = None,
                    timeout: int | None = None):
        """原样透传七头与内部签名到论坛（R12 / 两条链路分离）。"""
        target = self.cfg["forum_base"].rstrip("/") + path
        req = Request(target, data=body, method=method)
        req.add_header("Content-Type", "application/json")
        for name in TRUSTED_HEADERS:
            req.add_header(name, self.headers.get(name, ""))
        req.add_header("X-Internal-Sign", self.headers.get("X-Internal-Sign", ""))
        try:
            with urlopen(req, timeout=timeout or int(self.cfg["forum_timeout"])) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except HTTPError as exc:
            try:
                return exc.code, json.loads(exc.read() or b"{}")
            except json.JSONDecodeError:
                return exc.code, {}
        except (URLError, TimeoutError) as exc:
            return 0, {"error": str(getattr(exc, "reason", exc))}

    # ------------------------------------------------------------------ 同步
    def _sync_accounts(self, conn) -> dict:
        status, payload = self._forum_call("GET", self.cfg["forum_account_list_path"])
        if status != 200:
            raise RuntimeError(f"权威源不可达（status={status}）")
        accounts = (payload.get("data") or {}).get("accounts") or []
        batch = "sync-" + now_str().replace("-", "").replace(":", "").replace(" ", "")
        added = updated = 0
        for acc in accounts:
            uid = str(acc["user_id"])
            if not store.uid_ok(uid):
                continue
            fp = sha256_hex(f"{uid}|{store.norm(acc['username'])}|{store.norm(acc.get('email'))}|"
                            f"{acc.get('source_table')}#{acc.get('source_row_id')}")[:32]
            exist = store.get_map(conn, uid)
            fields = (acc["username"], store.norm(acc["username"]), acc.get("display_name"),
                      acc.get("email"), store.norm(acc.get("email")) or None,
                      acc.get("student_no"), acc.get("role") or "student",
                      acc.get("status") or "active", acc.get("account_source") or "legacy",
                      "answer.db", acc.get("source_table") or "user",
                      str(acc.get("source_row_id") or uid), fp, batch)
            try:
                if exist is None:
                    conn.execute(
                        """INSERT INTO uid_account_map
                           (forum_uid, username, username_norm, display_name, email, email_norm,
                            student_no, role, account_status, account_source, source_db,
                            source_table, source_row_id, identity_fingerprint, sync_batch,
                            requires_remediation)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)""", (uid,) + fields)
                    added += 1
                    store.audit_identity(conn, "mapping_add", uid, None, f"batch={batch}")
                else:
                    conn.execute(
                        """UPDATE uid_account_map SET username=?, username_norm=?, display_name=?,
                           email=?, email_norm=?, student_no=?, role=?, account_status=?,
                           account_source=?, source_db=?, source_table=?, source_row_id=?,
                           identity_fingerprint=?, sync_batch=?, updated_at=datetime('now','localtime')
                           WHERE forum_uid=?""", fields + (uid,))
                    updated += 1
            except sqlite3.IntegrityError as exc:
                conn.execute("INSERT INTO identity_conflict (kind, forum_uid, detail) VALUES (?,?,?)",
                             ("unique_collision", uid, f"{exc}"))
                continue
            conn.execute(
                "INSERT INTO uid_reservation (forum_uid, status, note) VALUES (?,?,?)"
                " ON CONFLICT(forum_uid) DO UPDATE SET status='allocated',"
                " updated_at=datetime('now','localtime')",
                (uid, "allocated", f"batch={batch}"))
            for platform in self.cfg["platforms"]:
                conn.execute(
                    "INSERT OR IGNORE INTO platform_account_profile (platform, forum_uid, platform_role)"
                    " VALUES (?,?,?)", (platform, uid, acc.get("role") or "student"))
        store.audit_identity(conn, "sync", None, None,
                             f"batch={batch} added={added} updated={updated}")
        return {"batch": batch, "added": added, "updated": updated, "source_total": len(accounts)}

    # ------------------------------------------------------------------ 登录
    def _login(self, payload: dict):
        request_id = self.headers.get("X-Request-Id") or new_request_id()
        platform = str(payload.get("platform") or "")
        issued_at = now_str()

        def fail(status, code, message, reason, uid=None):
            self._err(status, code, message, {
                "uid": None, "forum_uid": None, "uid_source": "",
                "platform": platform, "platform_user_id": None,
                "platform_id_generated": False, "reason": reason,
                "request_id": request_id, "issued_at": issued_at,
            })

        if platform not in self.cfg["platforms"]:
            fail(400, 40001, "platform 非法", "invalid_platform")
            return

        # 凭 AppKey 的平台必须与请求中的 platform 一致，跨平台冒用直接拒绝
        key_platform = self.app_platforms.get(self.headers.get("X-App-Key", ""), "")
        if key_platform != platform:
            fail(403, 40303, "AppKey 与 platform 不匹配", "app_key_platform_mismatch")
            return

        login = str(payload.get("login") or payload.get("username") or "").strip()
        password = str(payload.get("password") or "")
        if not login or not password:
            fail(400, 40001, "login / password 必填", "invalid_params")
            return

        body = json.dumps({"login": login, "password": password}).encode("utf-8")
        status, resp = self._forum_call("POST", self.cfg["forum_verify_path"], body)

        if status == 0:
            fail(502, 50200, "身份中心不可达", "identity_center_unreachable")
            return
        if status == 401 or resp.get("code") == 40104:
            conn = store.connect()
            try:
                store.audit_login(conn, request_id, platform, None, login,
                                  "failed", "invalid_credentials", self.client_address[0])
            finally:
                conn.close()
            fail(401, 40104, "账号确认失败", "invalid_credentials")
            return
        if status != 200 or resp.get("code") != 200:
            fail(502, 50200, "身份中心返回异常", "identity_center_error")
            return

        info = resp.get("data") or {}
        raw_uid = info.get("user_id")
        uid = "" if raw_uid is None else str(raw_uid)
        if not store.uid_ok(uid):
            fail(502, 50201, "论坛返回 uid 非法", "forum_uid_invalid")
            return

        conn = store.connect()
        try:
            row = store.get_map(conn, uid)
            if row is None:
                # R8：论坛新增账号时先自动补映射再返回
                try:
                    self._sync_accounts(conn)
                except RuntimeError:
                    pass
                row = store.get_map(conn, uid)
                if row is None:
                    conn.execute(
                        "INSERT INTO identity_conflict (kind, forum_uid, detail) VALUES (?,?,?)",
                        ("uid_mapping_missing", uid, "登录返回 uid 未登记且自动补映射失败"))
                    store.audit_login(conn, request_id, platform, None, login,
                                      "failed", "uid_mapping_missing", self.client_address[0])
                    fail(500, 50001, "uid 映射缺失，已阻断登录", "uid_mapping_missing")
                    return

            forum_row_id = str(info.get("source_row_id") or uid)
            if str(row["source_row_id"]) != forum_row_id:
                conn.execute(
                    "INSERT INTO identity_conflict (kind, forum_uid, detail) VALUES (?,?,?)",
                    ("uid_trace_mismatch", uid,
                     f"映射 source_row_id={row['source_row_id']} 论坛返回={forum_row_id}"))
                store.audit_login(conn, request_id, platform, None, login,
                                  "failed", "uid_trace_mismatch", self.client_address[0])
                fail(500, 50002, "uid 溯源不一致，已阻断登录", "uid_trace_mismatch")
                return

            # 资料变化（改名/改邮箱）不影响 uid，仅刷新并留痕
            if info.get("username") and info["username"] != row["username"]:
                conn.execute(
                    "UPDATE uid_account_map SET username=?, username_norm=?, display_name=?,"
                    " email=?, email_norm=?, updated_at=datetime('now','localtime')"
                    " WHERE forum_uid=?",
                    (info["username"], store.norm(info["username"]), info.get("display_name"),
                     info.get("email"), store.norm(info.get("email")) or None, uid))
                store.audit_identity(conn, "mapping_refresh", uid, platform, "登录时资料变更")

            store.audit_login(conn, request_id, platform, uid, row["username"],
                              "success", None, self.client_address[0])
            requires = bool(row["requires_remediation"]) or row["account_status"] == "unresolved"
        finally:
            conn.close()

        # R6：只返回 uid/forum_uid 与基础资料，不含任何平台侧标识
        self._ok({
            "uid": uid,
            "forum_uid": uid,
            "uid_source": "forum",
            "platform": platform,
            "username": info.get("username") or row["username"],
            "display_name": info.get("display_name") or row["display_name"],
            "role": info.get("role") or row["role"],
            "account_status": row["account_status"],
            "account_source": row["account_source"],
            "platform_user_id": None,
            "platform_id_generated": False,
            "requires_remediation": requires,
            "request_id": request_id,
            "issued_at": issued_at,
        })

    # ------------------------------------------------------------------ 业务
    def _post_business(self, payload: dict):
        hit = self._reject_platform_id(payload)
        if hit:
            self._err(400, 40001, f"禁止携带平台侧独立标识字段：{hit}", None)
            return
        for field in ("platform", "biz_type", "source_table", "source_pk", "forum_uid"):
            if not str(payload.get(field) or "").strip():
                self._err(400, 40001, f"缺少必填字段 {field}", None)
                return
        uid = str(payload["forum_uid"]).strip()
        if not store.uid_ok(uid):
            self._err(400, 40001, "forum_uid 必须为论坛原值（十进制字符串）", None)
            return
        conn = store.connect()
        try:
            if store.get_map(conn, uid) is None:
                self._err(400, 40001, "forum_uid 未在映射表登记", None)
                return
            biz_id = "biz_" + sha256_hex(
                f"{payload['platform']}|{payload['biz_type']}|{payload['source_table']}|"
                f"{payload['source_pk']}".encode("utf-8"))[:32]
            exist = conn.execute("SELECT * FROM biz_record WHERE biz_id=?", (biz_id,)).fetchone()
            if exist:
                self._ok({"biz_id": biz_id, "forum_uid": uid, "idempotent": True})
                return
            conn.execute(
                """INSERT INTO biz_record (biz_id, forum_uid, platform, biz_type, source_table,
                   source_pk, title, payload, occurred_at, source_digest)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
                (biz_id, uid, payload["platform"], payload["biz_type"],
                 payload["source_table"], str(payload["source_pk"]),
                 payload.get("title"), json.dumps(payload.get("payload"), ensure_ascii=False)
                 if payload.get("payload") is not None else None,
                 payload.get("occurred_at"), payload.get("source_digest")))
            store.audit_identity(conn, "biz_insert", uid, payload["platform"],
                                 f"{payload['biz_type']}#{payload['source_pk']}")
            self._ok({"biz_id": biz_id, "forum_uid": uid, "idempotent": False})
        finally:
            conn.close()

    def _post_profile(self, payload: dict):
        hit = self._reject_platform_id(payload)
        if hit:
            self._err(400, 40001, f"禁止携带平台侧独立标识字段：{hit}", None)
            return
        platform = str(payload.get("platform") or "")
        uid = str(payload.get("forum_uid") or "").strip()
        if platform not in self.cfg["platforms"] or not store.uid_ok(uid):
            self._err(400, 40001, "platform / forum_uid 非法", None)
            return
        conn = store.connect()
        try:
            if store.get_map(conn, uid) is None:
                self._err(400, 40001, "forum_uid 未在映射表登记", None)
                return
            perms = payload.get("permissions")
            extra = payload.get("extra")
            conn.execute(
                """INSERT INTO platform_account_profile
                   (platform, forum_uid, platform_role, permissions, extra)
                   VALUES (?,?,?,?,?)
                   ON CONFLICT(platform, forum_uid) DO UPDATE SET
                     platform_role=excluded.platform_role,
                     permissions=excluded.permissions,
                     extra=excluded.extra,
                     updated_at=datetime('now','localtime')""",
                (platform, uid, payload.get("platform_role"),
                 json.dumps(perms, ensure_ascii=False) if perms is not None else None,
                 json.dumps(extra, ensure_ascii=False) if extra is not None else None))
            store.audit_identity(conn, "profile_update", uid, platform, payload.get("platform_role"))
            self._ok({"platform": platform, "forum_uid": uid, "updated": True})
        except sqlite3.IntegrityError as exc:
            self._err(400, 40001, f"平台关联写入被约束拒绝：{exc}", None)
        finally:
            conn.close()

    # ------------------------------------------------------------------ 路由
    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        q = dict(parse_qsl(parsed.query, keep_blank_values=True))

        if path == "/healthz":
            if self.client_address[0] not in ("127.0.0.1", "::1"):
                self._err(403, 40303, "只允许回环访问", None)
                return
            self._ok({"status": "UP", "service": "jingyuan-identity", "at": now_str(),
                      "stats": store.stats()})
            return

        if not self._gate():
            return

        if path == "/identity/v1/uid":
            login = (q.get("login") or "").strip()
            uid = (q.get("forum_uid") or "").strip()
            if not login and not uid:
                self._err(400, 40001, "需要 login 或 forum_uid", None)
                return
            conn = store.connect()
            try:
                row = store.get_map(conn, uid) if uid else store.find_map_by_login(conn, login)
            finally:
                conn.close()
            if row is None:
                self._err(404, 40001, "uid 未登记", {"uid": None, "forum_uid": None,
                                                    "platform_user_id": None,
                                                    "platform_id_generated": False})
                return
            self._ok({"uid": row["forum_uid"], "forum_uid": row["forum_uid"],
                      "uid_source": "forum", "username": row["username"],
                      "display_name": row["display_name"], "role": row["role"],
                      "account_status": row["account_status"],
                      "platform_user_id": None, "platform_id_generated": False,
                      "requires_remediation": bool(row["requires_remediation"])})
            return

        if path.startswith("/identity/v1/uid/"):
            uid = unquote(path.rsplit("/", 1)[-1])
            conn = store.connect()
            try:
                row = store.get_map(conn, uid)
            finally:
                conn.close()
            if row is None:
                self._err(404, 40001, "uid 未登记", None)
                return
            self._ok({"uid": row["forum_uid"], "forum_uid": row["forum_uid"],
                      "uid_source": "forum", "username": row["username"],
                      "display_name": row["display_name"], "role": row["role"],
                      "account_status": row["account_status"],
                      "platform_user_id": None, "platform_id_generated": False})
            return

        if path == "/identity/v1/map":
            conn = store.connect()
            try:
                rows = [dict(r) for r in conn.execute("SELECT * FROM v_uid_map_full").fetchall()]
            finally:
                conn.close()
            self._ok({"total": len(rows), "rows": rows})
            return

        if path == "/identity/v1/business":
            uid = (q.get("forum_uid") or "").strip()
            if not uid:
                self._err(400, 40001, "必须指定 forum_uid", None)
                return
            conn = store.connect()
            try:
                rows = [dict(r) for r in conn.execute(
                    "SELECT * FROM biz_record WHERE forum_uid=? ORDER BY platform, biz_type",
                    (uid,)).fetchall()]
            finally:
                conn.close()
            self._ok({"forum_uid": uid, "total": len(rows), "rows": rows})
            return

        if path == "/identity/v1/profiles":
            conn = store.connect()
            try:
                if q.get("forum_uid"):
                    rows = [dict(r) for r in conn.execute(
                        "SELECT * FROM platform_account_profile WHERE forum_uid=? ORDER BY platform",
                        (q["forum_uid"],)).fetchall()]
                else:
                    rows = [dict(r) for r in conn.execute(
                        "SELECT * FROM platform_account_profile"
                        " ORDER BY platform, CAST(forum_uid AS INTEGER)").fetchall()]
                total = conn.execute("SELECT COUNT(*) FROM platform_account_profile").fetchone()[0]
            finally:
                conn.close()
            self._ok({"total": total, "rows": rows})
            return

        if path == "/identity/v1/conflicts":
            conn = store.connect()
            try:
                rows = [dict(r) for r in conn.execute(
                    "SELECT * FROM identity_conflict ORDER BY id").fetchall()]
            finally:
                conn.close()
            self._ok({"total": len(rows), "rows": rows})
            return

        if path == "/identity/v1/integrity":
            rows = store.integrity_rows()
            errors = [r for r in rows if r["severity"] == "error" and r["cnt"] > 0]
            warns = [r for r in rows if r["severity"] == "warn" and r["cnt"] > 0]
            self._ok({"checks": rows, "error_count": len(errors), "warn_count": len(warns),
                      "identity_chain": store.verify_chain("identity_audit"),
                      "login_chain": store.verify_chain("login_audit"),
                      "stats": store.stats()})
            return

        if path == "/identity/v1/export":
            self._ok(store.export_all())
            return

        if path == "/identity/v1/uid-rule":
            self._ok({"version": "v1.0", "rules": [
                {"id": rid, "title": title, "detail": detail} for rid, title, detail in UID_RULES]})
            return

        self._err(404, 40400, "not found", None)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > int(self.cfg["max_body_bytes"]):
            self._err(413, 40001, "请求体超过 64KB", None)
            return

        if not self._gate():
            return

        raw = self._body()
        try:
            payload = json.loads(raw or b"{}")
            if not isinstance(payload, dict):
                raise ValueError
        except (json.JSONDecodeError, ValueError):
            self._err(400, 40001, "请求体必须是 JSON 对象", None)
            return

        if path == "/identity/v1/login":
            hit = self._reject_platform_id(payload)
            if hit:
                self._err(400, 40001, f"禁止携带平台侧独立标识字段：{hit}", None)
                return
            self._login(payload)
            return

        if path == "/identity/v1/business":
            self._post_business(payload)
            return

        if path == "/identity/v1/platform-profile":
            self._post_profile(payload)
            return

        if path == "/identity/v1/sync":
            conn = store.connect()
            try:
                self._ok(self._sync_accounts(conn))
            except RuntimeError as exc:
                self._err(502, 50200, str(exc), None)
            finally:
                conn.close()
            return

        self._err(404, 40400, "not found", None)


def serve(port: int | None = None) -> ThreadingHTTPServer:
    store.init_schema()
    cfg = load_config()
    httpd = ThreadingHTTPServer((cfg["identity_bind"], port or int(cfg["identity_port"])),
                                IdentityHandler)
    httpd.daemon_threads = True
    return httpd


if __name__ == "__main__":
    store.init_schema()
    cfg = load_config()
    print(f"统一账号服务 {cfg['identity_bind']}:{cfg['identity_port']}（四道闸已启用）")
    print(f"  AppKey 白名单: {sorted(IdentityHandler.app_secrets)}")
    serve().serve_forever()
