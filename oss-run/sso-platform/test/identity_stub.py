#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地联调用「统一账号服务」桩：按 L2 五头与七头内部签名两种方式验签。

仅用于本机自测统一登录平台的调用契约，不部署到服务器（服务器上是真实 jingyuan-identity）。
"""
import hashlib
import hmac
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlparse, quote_plus

APP_SECRET = os.environ.get("STUB_APP_SECRET", "stub-app-secret")
INTERNAL_SECRET = os.environ.get("STUB_INTERNAL_SECRET", "stub-internal-secret")
PORT = int(os.environ.get("STUB_PORT", "9099"))

USERS = {
    "admin": {"password": "12345678", "uid": "1", "role": "admin", "display_name": "admin"},
    "zhangtongxue": {"password": "99999999", "uid": "4", "role": "student", "display_name": "张同学"},
    "litongxue": {"password": "88888888", "uid": "5", "role": "student", "display_name": "李同学"},
}


def canonical_query(q):
    pairs = parse_qsl(q, keep_blank_values=True)
    pairs.sort(key=lambda kv: (kv[0], kv[1]))
    return "&".join("%s=%s" % (quote_plus(k), quote_plus(v)) for k, v in pairs)


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("[stub] " + (fmt % args) + "\n")

    def _send(self, code, obj):
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        if urlparse(self.path).path == "/healthz":
            return self._send(200, {"status": "UP", "service": "identity-stub"})
        return self._send(404, {"code": 40400})

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path = urlparse(self.path).path
        if path != "/identity/v1/login":
            return self._send(404, {"code": 40400})
        if not self._verify(path, raw):
            return self._send(403, {"code": 40303, "message": "签名校验失败"})
        body = json.loads(raw.decode("utf-8") or "{}")
        user = USERS.get((body.get("login") or body.get("username") or "").strip())
        if not user or user["password"] != (body.get("pass") or body.get("password")):
            return self._send(401, {"code": 40104, "message": "账号确认失败",
                                    "data": {"uid": None, "forum_uid": None, "reason": "invalid_credentials"}})
        return self._send(200, {"code": 200, "message": "ok", "data": {
            "uid": user["uid"], "forum_uid": user["uid"], "uid_source": "forum",
            "platform": body.get("platform") or "forum",
            "username": body.get("login") or body.get("username"),
            "display_name": user["display_name"], "role": user["role"],
            "account_status": "active", "account_source": "legacy",
            "platform_user_id": None, "platform_id_generated": False,
            "requires_remediation": False,
            "request_id": hashlib.sha256(raw).hexdigest()[:16],
            "issued_at": "2026-11-06 12:00:00"}})

    def _verify(self, path, raw):
        h = self.headers
        # 方式一：L2 五头
        app_key = h.get("X-App-Key")
        if app_key:
            ts = h.get("X-Timestamp") or ""
            nonce = h.get("X-Nonce") or ""
            sign = h.get("X-Signature") or ""
            rows = [app_key, ts, nonce, "POST", path, canonical_query(urlparse(self.path).query),
                    hashlib.sha256(raw).hexdigest()]
            want = hmac.new(APP_SECRET.encode(), "\n".join(rows).encode(), hashlib.sha256).hexdigest()
            return hmac.compare_digest(want, sign)
        # 方式二：七头内部签名
        sign = h.get("X-Internal-Sign")
        if sign:
            vals = [h.get("X-User-Id") or "", h.get("X-User-Role") or "", h.get("X-Client-Id") or "",
                    h.get("X-Token-Exp") or "", h.get("X-Request-Id") or "", h.get("X-Auth-Mode") or "",
                    h.get("X-Timestamp") or ""]
            want = hmac.new(INTERNAL_SECRET.encode(), "\n".join(vals).encode(), hashlib.sha256).hexdigest()
            return hmac.compare_digest(want, sign)
        return False


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), H)
    sys.stderr.write("identity stub listening on 127.0.0.1:%d\n" % PORT)
    srv.serve_forever()
