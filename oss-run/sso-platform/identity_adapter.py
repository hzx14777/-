#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""统一登录平台 · 身份中心适配层

职责边界（严格遵守《统一账号体系与uid返回规则》R1–R3）：
  - 只向统一账号服务（jingyuan-identity, 127.0.0.1:9099）核对账号，拿到论坛原 uid；
  - 不生成、不派生、不改写任何身份标识（无 platform_user_id / sub / local_user_id）；
  - 不缓存口令、不写论坛库、不签发论坛会话。

调用策略（按优先级，首次成功即固化到 config.effective_strategy，避免每次试探）：
  1. official-module  同机 import /opt/jingyuan-identity/identity_client.py 的函数（无口令进 argv）
  2. official-cli     subprocess 调 identity_client.py login <platform> <user> <pass>（文档给定 CLI 契约）
  3. direct-l2        自行按 L2 五头 HMAC 直连 /identity/v1/login
  4. direct-internal  自行按「七可信头 + X-Internal-Sign」直连 /identity/v1/login
"""
import hashlib
import hmac
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

IDENTITY_DIR = "/opt/jingyuan-identity"
IDENTITY_CLIENT = os.path.join(IDENTITY_DIR, "identity_client.py")
STRATEGIES = ("official-module", "official-cli", "direct-l2", "direct-internal")


class IdentityError(Exception):
    def __init__(self, code, reason, detail=""):
        Exception.__init__(self, reason)
        self.code = code
        self.reason = reason
        self.detail = detail


def _now_ts():
    return int(time.time())


def _new_request_id():
    return uuid.uuid4().hex


def _sha256(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def canonical_query(raw_query):
    """与网关 L2 规范一致：按 key 排序，值做 quote_plus。"""
    if not raw_query:
        return ""
    pairs = urllib.parse.parse_qsl(raw_query, keep_blank_values=True)
    pairs.sort(key=lambda kv: (kv[0], kv[1]))
    return "&".join("%s=%s" % (urllib.parse.quote_plus(k), urllib.parse.quote_plus(v))
                    for k, v in pairs)


class IdentityAdapter(object):
    def __init__(self, cfg, logger=None):
        self.base = (cfg.get("base") or "http://127.0.0.1:9099").rstrip("/")
        self.app_key = cfg.get("app_key") or "jy-sso-svc"
        self.app_secret = cfg.get("app_secret") or ""
        self.internal_secret = cfg.get("internal_secret") or ""
        self.login_path = cfg.get("login_path") or "/identity/v1/login"
        self.timeout = float(cfg.get("timeout") or 6)
        self.prefer = cfg.get("strategy") or ""
        self.client_module = cfg.get("client_module") or IDENTITY_DIR
        # 线上契约：请求体字段为 login / pass（不是 username / password）
        self.user_field = cfg.get("user_field") or "login"
        self.pass_field = cfg.get("pass_field") or "pass"
        self.log = logger or (lambda *a, **k: None)
        self._effective = None
        self._module = None

    # ---------- 对外唯一入口 ----------
    def login(self, platform, username, password):
        """返回 dict（论坛原 uid 等）。失败抛 IdentityError，绝不返回替代标识。"""
        if not username or not password:
            raise IdentityError(40104, "invalid_credentials")
        order = list(STRATEGIES)
        if self.prefer in order:
            order.remove(self.prefer)
            order.insert(0, self.prefer)
        last = None
        for name in order:
            try:
                data = getattr(self, "_try_" + name.replace("-", "_"))(platform, username, password)
                if data is not None:
                    if self._effective != name:
                        self._effective = name
                        self.log("[identity] strategy=%s ok" % name)
                    return data
            except IdentityError as exc:
                # 明确的业务失败（密码错/账号不存在）直接上抛，不做策略试探
                if exc.code in (40104, 40001):
                    raise
                last = exc
                self.log("[identity] strategy=%s failed: %s %s" % (name, exc.reason, exc.detail))
            except Exception as exc:  # noqa: BLE001 策略不可用时继续下一个
                last = IdentityError(50200, "identity_unreachable", str(exc))
                self.log("[identity] strategy=%s error: %s" % (name, exc))
        if last is None:
            last = IdentityError(50200, "identity_unreachable", "all strategies exhausted")
        raise last

    # ---------- 1. 同机模块 ----------
    def _load_module(self):
        if self._module is not None:
            return self._module
        if not os.path.isdir(self.client_module):
            self._module = False
            return False
        if self.client_module not in sys.path:
            sys.path.insert(0, self.client_module)
        try:
            import identity_client  # type: ignore
            self._module = identity_client
        except Exception as exc:  # noqa: BLE001
            self.log("[identity] import identity_client failed: %s" % exc)
            self._module = False
        return self._module

    def _try_official_module(self, platform, username, password):
        mod = self._load_module()
        if not mod:
            return None
        os.environ.setdefault("JY_APP_PID", self.app_key)
        os.environ.setdefault("JY_APP_SECRET", self.app_secret)
        for attr in ("login", "identity_login", "verify_account", "verify"):
            fn = getattr(mod, attr, None)
            if not callable(fn):
                continue
            try:
                res = fn(platform, username, password)
            except TypeError:
                try:
                    res = fn(username, password, platform)
                except Exception:  # noqa: BLE001
                    continue
            except Exception as exc:  # noqa: BLE001
                raise IdentityError(50200, "identity_unreachable", "%s: %s" % (attr, exc))
            return self._normalize(res)
        return None

    # ---------- 2. 官方 CLI ----------
    def _try_official_cli(self, platform, username, password):
        if not os.path.isfile(IDENTITY_CLIENT):
            return None
        env = dict(os.environ)
        env["JY_APP_PID"] = self.app_key
        env["JY_APP_SECRET"] = self.app_secret
        try:
            proc = subprocess.run(
                [sys.executable or "python3", IDENTITY_CLIENT, "login", platform, username, password],
                env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=self.timeout + 4)
        except Exception as exc:  # noqa: BLE001
            raise IdentityError(50200, "identity_unreachable", "cli: %s" % exc)
        out = (proc.stdout or b"").decode("utf-8", "replace").strip()
        payload = _extract_json(out)
        if payload is None:
            raise IdentityError(50200, "identity_bad_response", (proc.stderr or b"").decode("utf-8", "replace")[:300])
        return self._normalize(payload, http_code=proc.returncode)

    # ---------- 3/4. 直连 ----------
    def _post(self, body, headers):
        raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        req = urllib.request.Request(self.base + self.login_path, data=raw, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Content-Length", str(len(raw)))
        for k, v in headers.items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                text = resp.read().decode("utf-8", "replace")
                return resp.getcode(), text
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode("utf-8", "replace")

    def _l2_headers(self, method, path, raw_body):
        ts = str(_now_ts())
        nonce = uuid.uuid4().hex
        rows = [self.app_key, ts, nonce, method.upper(), path, "", _sha256(raw_body)]
        sign = hmac.new(self.app_secret.encode("utf-8"),
                        "\n".join(rows).encode("utf-8"), hashlib.sha256).hexdigest()
        return {
            "X-App-Key": self.app_key,
            "X-Timestamp": ts,
            "X-Nonce": nonce,
            "X-Sign-Alg": "HMAC-SHA256",
            "X-Signature": sign,
        }

    def _build_body(self, platform, username, password, alt=False):
        if alt:
            return {"platform": platform, "username": username, "password": password}
        return {"platform": platform, self.user_field: username, self.pass_field: password}

    def _internal_headers(self, username):
        ts = str(_now_ts())
        req_id = _new_request_id()
        client_id = self.app_key
        values = [username or "", "user", client_id, str(_now_ts() + 300), req_id, "password", ts]
        sign = hmac.new(self.internal_secret.encode("utf-8"),
                        "\n".join(values).encode("utf-8"), hashlib.sha256).hexdigest()
        return {
            "X-User-Id": username or "",
            "X-User-Role": "user",
            "X-Client-Id": client_id,
            "X-Token-Exp": str(_now_ts() + 300),
            "X-Request-Id": req_id,
            "X-Auth-Mode": "password",
            "X-Timestamp": ts,
            "X-Internal-Sign": sign,
        }

    def _direct(self, platform, username, password, mode):
        last = None
        for alt in (False, True):
            body = self._build_body(platform, username, password, alt=alt)
            if mode == "l2":
                raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                code, text = self._post(body, self._l2_headers("POST", self.login_path, raw))
            else:
                code, text = self._post(body, self._internal_headers(username))
            payload = _extract_json(text)
            if payload is None:
                raise IdentityError(50200, "identity_bad_response", text[:300])
            # 字段名不符（线上为 login/pass，旧实现为 username/password）时换一套再试一次
            if code == 400 and "缺失" in str(payload.get("message", "")):
                last = IdentityError(40001, "invalid_params", str(payload.get("message")))
                continue
            payload["_http"] = code
            return self._normalize(payload, http_code=code)
        raise last or IdentityError(50200, "identity_bad_response", "no body strategy worked")

    def _try_direct_l2(self, platform, username, password):
        if not self.app_secret:
            return None
        return self._direct(platform, username, password, "l2")

    def _try_direct_internal(self, platform, username, password):
        if not self.internal_secret:
            return None
        return self._direct(platform, username, password, "internal")

    # ---------- 归一化：只认 uid / forum_uid ----------
    def _normalize(self, payload, http_code=None):
        if not isinstance(payload, dict):
            raise IdentityError(50200, "identity_bad_response", "payload not dict")
        code = payload.get("code", http_code if http_code is not None else 200)
        data = payload.get("data")
        if data is None:
            data = payload
        if not isinstance(data, dict):
            raise IdentityError(50200, "identity_bad_response", "data not dict")

        uid = data.get("uid")
        forum_uid = data.get("forum_uid")
        try:
            code_int = int(code)
        except (TypeError, ValueError):
            code_int = 50000

        if code_int != 200 or not uid:
            reason = data.get("reason") or payload.get("message") or "invalid_credentials"
            if code_int in (50001, 50002):
                raise IdentityError(code_int, reason)
            if code_int in (50200, 50201):
                raise IdentityError(code_int, reason)
            raise IdentityError(40104, "invalid_credentials")

        if forum_uid and str(forum_uid) != str(uid):
            raise IdentityError(50002, "uid_trace_mismatch", "uid=%s forum_uid=%s" % (uid, forum_uid))
        uid_str = str(uid)
        if not uid_str.isdigit():
            raise IdentityError(50201, "identity_uid_invalid", uid_str)

        return {
            "uid": uid_str,
            "forum_uid": uid_str,
            "uid_source": data.get("uid_source") or "forum",
            "username": data.get("username") or "",
            "display_name": data.get("display_name") or data.get("username") or "",
            "role": data.get("role") or "user",
            "account_status": data.get("account_status") or "active",
            "account_source": data.get("account_source") or "",
            "requires_remediation": bool(data.get("requires_remediation")),
            "request_id": data.get("request_id") or payload.get("request_id") or _new_request_id(),
            "issued_at": data.get("issued_at") or time.strftime("%Y-%m-%d %H:%M:%S"),
        }


def _extract_json(text):
    """从 CLI 输出/响应体里提取 JSON 对象（容忍前置日志行）。"""
    if not text:
        return None
    text = text.strip()
    try:
        return json.loads(text)
    except ValueError:
        pass
    start = text.find("{")
    while start != -1:
        depth = 0
        for idx in range(start, len(text)):
            ch = text[idx]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    try:
                        return json.loads(text[start:idx + 1])
                    except ValueError:
                        break
        start = text.find("{", start + 1)
    return None
