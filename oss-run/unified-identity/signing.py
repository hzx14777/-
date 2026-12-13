"""签名与哈希链 —— 全平台唯一的签名实现，其他模块禁止自行拼接签名串。

两套凭证，两条链路，严格分离：

1) 用户登录链路（平台 BFF → 网关 → 统一账号服务 → 论坛）
   - 平台用 L2 五头 HMAC 证明「这个服务是谁」：
       X-App-Key / X-Timestamp / X-Nonce / X-Alg: HMAC-SHA256 / X-Signature
   - canonical 串（7 段，\\n 连接，顺序固定）：
       METHOD
       path                       (不含 query，不含 host)
       canonical_query            (按 key 排序，quote_plus 编码，k=v 以 & 连接)
       X-App-Key
       X-Timestamp
       X-Nonce
       sha256_hex(rawBody)
   - X-Signature = hex(HMAC-SHA256(AppSecret, canonical))

2) 平台间服务调用链路（网关 → 统一账号服务 → 论坛）
   - 网关用七可信头 + X-Internal-Sign 证明「这个服务是谁」：
       X-User-Id / X-User-Role / X-Client-Id / X-Token-Exp /
       X-Request-Id / X-Auth-Mode / X-Timestamp
   - X-Internal-Sign = hex(HMAC-SHA256(内部签名密钥, "\\n".join(七头值)))
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
import time
from urllib.parse import quote_plus

TRUSTED_HEADERS = [
    "X-User-Id",
    "X-User-Role",
    "X-Client-Id",
    "X-Token-Exp",
    "X-Request-Id",
    "X-Auth-Mode",
    "X-Timestamp",
]
# 网关必须剥离的同名入站头，防止伪造
FORGED_HEADER_BLACKLIST = TRUSTED_HEADERS + ["X-Internal-Sign", "X-Signature", "X-App-Key"]


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def hmac_hex(secret: str, message: str) -> str:
    return hmac.new(secret.encode("utf-8"), message.encode("utf-8"), hashlib.sha256).hexdigest()


def const_eq(a: str, b: str) -> bool:
    return hmac.compare_digest((a or "").encode("utf-8"), (b or "").encode("utf-8"))


def canonical_query(pairs) -> str:
    """与 Python quote_plus 语义一致；Node 侧用 encodeURIComponent + 空格转 %20 对齐。"""
    items = sorted((str(k), "" if v is None else str(v)) for k, v in pairs)
    return "&".join(f"{quote_plus(k)}={quote_plus(v)}" for k, v in items)


def canonical_l2(method: str, path: str, query: str, app_key: str,
                 timestamp: str, nonce: str, body: bytes) -> str:
    return "\n".join([
        method.upper(),
        path,
        query or "",
        app_key,
        timestamp,
        nonce,
        sha256_hex(body or b""),
    ])


def sign_l2(secret: str, method: str, path: str, query: str, app_key: str,
            body: bytes, timestamp: str | None = None, nonce: str | None = None) -> dict:
    ts = timestamp or str(int(time.time()))
    nc = nonce or secrets.token_hex(16)
    sig = hmac_hex(secret, canonical_l2(method, path, query, app_key, ts, nc, body))
    return {
        "X-App-Key": app_key,
        "X-Timestamp": ts,
        "X-Nonce": nc,
        "X-Alg": "HMAC-SHA256",
        "X-Signature": sig,
    }


def internal_sign(secret: str, header_values) -> str:
    return hmac_hex(secret, "\n".join(str(v) for v in header_values))


def chain_hash(prev_hash: str, fields) -> str:
    return sha256_hex((prev_hash + "|" + "|".join("" if f is None else str(f)
                                                  for f in fields)).encode("utf-8"))


def new_request_id() -> str:
    return secrets.token_hex(16)


def now_str() -> str:
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime())
