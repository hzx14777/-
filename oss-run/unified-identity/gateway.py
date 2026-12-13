"""统一 API 网关（本地等价实现，正式环境为 APISIX 路由 jy-identity-api 优先级 2600）。

职责（不做业务）：
1. L2 五头验签：X-App-Key 白名单 + X-Alg + ±300s 时间窗 + Nonce 防重放 + HMAC 签名；
2. 剥离任何入站伪造的可信头（X-User-* / X-Client-Id / X-Internal-Sign）；
3. 注入七可信头（固定顺序）+ X-Internal-Sign，原样转发 rawBody；
4. 默认拒绝：白名单之外一律 404，不暴露身份服务直连端口。
"""
from __future__ import annotations

import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse, parse_qsl
from urllib.request import Request, urlopen

from config import app_platform_map, app_secret_map, load_config, load_secrets
from signing import (FORGED_HEADER_BLACKLIST, TRUSTED_HEADERS, canonical_l2,
                     canonical_query, const_eq, hmac_hex, internal_sign, new_request_id)

ALLOWED_PREFIXES = ("/identity/v1/",)
ALLOWED_EXACT = ("/identity/v1",)

_nonce_cache: dict[str, float] = {}


class GatewayHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "jingyuan-gateway/apisix-equiv"

    cfg = load_config()
    secrets_data = load_secrets(cfg)
    app_secrets = app_secret_map(secrets_data)
    app_platforms = app_platform_map(secrets_data)

    def log_message(self, fmt, *args):
        sys.stderr.write("[gateway] %s %s\n" % (self.address_string(), fmt % args))

    # ------------------------------------------------------------------
    def _send_json(self, status: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _deny(self, reason: str, code: int = 40303, status: int = 403):
        self._send_json(status, {"code": code, "message": reason, "data": None})

    # ------------------------------------------------------------------
    def _verify_l2(self, method: str, path: str, query_pairs, body: bytes):
        app_key = self.headers.get("X-App-Key", "")
        ts = self.headers.get("X-Timestamp", "")
        nonce = self.headers.get("X-Nonce", "")
        alg = self.headers.get("X-Alg", "")
        sig = self.headers.get("X-Signature", "")

        if not app_key or not ts or not nonce or not sig:
            return None, "缺少签名头（X-App-Key/X-Timestamp/X-Nonce/X-Signature）"
        if alg != "HMAC-SHA256":
            return None, "不支持的 X-Alg"
        secret = self.app_secrets.get(app_key)
        if not secret:
            return None, "未授权的 AppKey"
        try:
            skew = abs(int(time.time()) - int(ts))
        except ValueError:
            return None, "时间戳非法"
        if skew > int(self.cfg["sso_time_window"]):
            return None, f"时间戳超出 ±{self.cfg['sso_time_window']}s 时间窗"

        now = time.time()
        for k, exp in list(_nonce_cache.items()):
            if exp < now:
                _nonce_cache.pop(k, None)
        cache_key = f"{app_key}:{nonce}"
        if cache_key in _nonce_cache:
            return None, "Nonce 已被使用（防重放）"

        expect = hmac_hex(secret, canonical_l2(method, path, canonical_query(query_pairs),
                                               app_key, ts, nonce, body))
        if not const_eq(expect, sig):
            return None, "签名校验失败"
        _nonce_cache[cache_key] = now + int(self.cfg["sso_time_window"])
        return app_key, None

    # ------------------------------------------------------------------
    def _session_identity(self) -> tuple[str, str, str]:
        """由网关自行解出会话身份；客户端自带的 X-User-* 一律不采信。

        会话票据 X-YJ-Session 由平台 BFF 用会话密钥签发（uid.exp.hmac），
        网关验签解出 uid —— 等价于正式环境 APISIX 的 session 插件。
        """
        token = self.headers.get("X-YJ-Session", "")
        if token.count(".") != 2:
            return "-", "anonymous", "0"
        uid, exp, sig = token.split(".")
        if not uid.isdigit() or not exp.isdigit() or int(exp) < int(time.time()):
            return "-", "anonymous", "0"
        expect = hmac_hex(self.secrets_data["session_secret"], f"{uid}.{exp}")
        if not const_eq(expect, sig):
            return "-", "anonymous", "0"
        return uid, "user", exp

    def _proxy(self, method: str, path: str, query: str, body: bytes):
        ts = str(int(time.time()))
        user_id, user_role, token_exp = self._session_identity()
        client_id = self.headers.get("X-Client-Id") or self.headers.get("X-App-Key", "")
        request_id = self.headers.get("X-Request-Id") or new_request_id()
        auth_mode = "credential" if path.endswith("/login") else (
            "session" if user_id != "-" else "service")

        values = [user_id, user_role, client_id, token_exp, request_id, auth_mode, ts]
        sign = internal_sign(self.secrets_data["internal_forum_secret"], values)

        target = f"http://{self.cfg['identity_bind']}:{self.cfg['identity_port']}{path}"
        if query:
            target += "?" + query

        req = Request(target, data=body if method in ("POST", "PUT") else None, method=method)
        req.add_header("Content-Type", self.headers.get("Content-Type", "application/json"))
        for name, value in zip(TRUSTED_HEADERS, values):
            req.add_header(name, value)
        req.add_header("X-Internal-Sign", sign)
        req.add_header("X-Forwarded-For", self.client_address[0])

        try:
            with urlopen(req, timeout=10) as resp:
                raw = resp.read()
                status = resp.status
                ctype = resp.headers.get("Content-Type", "application/json; charset=utf-8")
        except HTTPError as exc:
            raw = exc.read()
            status = exc.code
            ctype = "application/json; charset=utf-8"
        except URLError as exc:
            self._send_json(502, {"code": 50200, "message": f"身份服务不可达: {exc.reason}",
                                  "data": None})
            return

        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("X-Request-Id", request_id)
        self.send_header("X-Gateway", "jingyuan-gateway")
        self.end_headers()
        self.wfile.write(raw)

    # ------------------------------------------------------------------
    def _handle(self, method: str):
        parsed = urlparse(self.path)
        path = parsed.path
        query_pairs = parse_qsl(parsed.query, keep_blank_values=True)
        query = canonical_query(query_pairs)

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length > int(self.cfg["max_body_bytes"]):
            self._deny("请求体超过 64KB", code=40001, status=413)
            return
        body = self.rfile.read(length) if length else b""

        if path == "/healthz" or path == "/gateway/health":
            self._send_json(200, {"status": "UP", "role": "gateway",
                                  "identity": f"{self.cfg['identity_bind']}:{self.cfg['identity_port']}",
                                  "app_keys": sorted(self.app_secrets)})
            return

        if not (path in ALLOWED_EXACT or path.startswith(ALLOWED_PREFIXES)):
            self._deny("路由不存在（默认拒绝）", code=40400, status=404)
            return

        app_key, reason = self._verify_l2(method, path, query_pairs, body)
        if reason:
            self._deny(reason)
            return
        self._proxy(method, path, query, body)

    def do_GET(self):
        self._handle("GET")

    def do_POST(self):
        self._handle("POST")


def serve(port: int | None = None) -> ThreadingHTTPServer:
    cfg = load_config()
    httpd = ThreadingHTTPServer((cfg["gateway_bind"], port or int(cfg["gateway_port"])),
                                GatewayHandler)
    httpd.daemon_threads = True
    return httpd


if __name__ == "__main__":
    cfg = load_config()
    print(f"统一 API 网关 {cfg['gateway_bind']}:{cfg['gateway_port']} -> "
          f"{cfg['identity_bind']}:{cfg['identity_port']}")
    serve().serve_forever()
