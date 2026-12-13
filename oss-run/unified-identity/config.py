"""统一配置与密钥加载。

密钥优先级：环境变量 > configs/secrets.json（POSIX 强制 600）> 首次启动自动生成。
源码与配置模板内不出现任何真实密钥；日志与响应只打印指纹（sha256 前 12 位）。
"""
from __future__ import annotations

import hashlib
import json
import os
import secrets as pysecrets
import stat
from pathlib import Path

ROOT = Path(__file__).resolve().parent
CONFIG_DIR = ROOT / "configs"
DATA_DIR = ROOT / "data"
EXPORT_DIR = ROOT / "exports"
LOG_DIR = ROOT / "logs"

DEFAULT_CONFIG = {
    "forum_base": "http://127.0.0.1:9088",
    "forum_verify_path": "/answer/api/v1/account/verify",
    "forum_account_list_path": "/answer/api/v1/account/list",
    "forum_timeout": 5,
    "identity_bind": "127.0.0.1",
    "identity_port": 9099,
    "gateway_bind": "127.0.0.1",
    "gateway_port": 8088,
    "demo_bff_bind": "127.0.0.1",
    "demo_bff_port": 8089,
    "sso_time_window": 300,
    "max_body_bytes": 64 * 1024,
    "internal_time_window": 300,
    "strict_credentials": True,
    "platforms": ["forum", "learning", "exam", "workshop", "plaza"],
}

APP_PLATFORMS = {
    "jy-forum-svc": "forum",
    "jy-learning-svc": "learning",
    "jy-exam-svc": "exam",
    "jy-workshop-svc": "workshop",
    "jy-plaza-svc": "plaza",
    "jy-identity-admin": "identity-admin",
}


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    path = CONFIG_DIR / "app.json"
    if path.exists():
        cfg.update(json.loads(path.read_text(encoding="utf-8")))
    for env_key, cfg_key in (
        ("YJ_IDENTITY_PORT", "identity_port"),
        ("YJ_GATEWAY_PORT", "gateway_port"),
        ("YJ_FORUM_BASE", "forum_base"),
    ):
        if os.environ.get(env_key):
            val = os.environ[env_key]
            cfg[cfg_key] = int(val) if val.isdigit() else val
    return cfg


def fingerprint(secret: str) -> str:
    return hashlib.sha256(secret.encode("utf-8")).hexdigest()[:12]


def _secrets_path() -> Path:
    env = os.environ.get("YJ_IDENTITY_SECRETS")
    return Path(env) if env else CONFIG_DIR / "secrets.json"


def _generate() -> dict:
    return {
        "_note": "本机演示密钥，首次启动自动生成；生产请轮换并由 0600 文件或环境变量注入",
        "internal_forum_secret": pysecrets.token_hex(32),
        "session_secret": pysecrets.token_hex(32),
        "app_keys": {
            app_key: {
                "secret": pysecrets.token_hex(32),
                "platform": platform,
                "enabled": True,
            }
            for app_key, platform in APP_PLATFORMS.items()
        },
    }


def load_secrets(cfg: dict) -> dict:
    """加载密钥；strict_credentials 开启时缺失即拒绝启动。"""
    path = _secrets_path()
    data = None
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SystemExit(f"密钥文件格式错误：{path} -> {exc}")

    env_internal = os.environ.get("YJ_INTERNAL_FORUM_SECRET")
    env_session = os.environ.get("YJ_SESSION_SECRET")
    if env_internal and env_session and data is None:
        data = {"internal_forum_secret": env_internal, "session_secret": env_session,
                "app_keys": {}}

    if data is None:
        data = _generate()
        CONFIG_DIR.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        try:
            os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)  # 0600
        except OSError:
            pass

    if env_internal:
        data["internal_forum_secret"] = env_internal
    if env_session:
        data["session_secret"] = env_session

    # 环境变量可覆盖单个 AppSecret：YJ_APP_SECRET_<APPKEY 大写，连字符换下划线>
    for app_key, item in (data.get("app_keys") or {}).items():
        env_name = "YJ_APP_SECRET_" + app_key.upper().replace("-", "_")
        if os.environ.get(env_name):
            item["secret"] = os.environ[env_name]

    if cfg.get("strict_credentials", True):
        missing = [k for k in ("internal_forum_secret", "session_secret")
                   if not data.get(k)]
        if missing:
            raise SystemExit(f"严格模式：缺少密钥 {missing}，拒绝启动")
        if not data.get("app_keys"):
            raise SystemExit("严格模式：未配置任何 AppKey，拒绝启动")

    return data


def app_secret_map(secrets_data: dict) -> dict:
    """{app_key: secret}，仅包含 enabled 的条目。"""
    return {
        k: v["secret"]
        for k, v in (secrets_data.get("app_keys") or {}).items()
        if v.get("enabled", True) and v.get("secret")
    }


def app_platform_map(secrets_data: dict) -> dict:
    return {
        k: v.get("platform", "")
        for k, v in (secrets_data.get("app_keys") or {}).items()
        if v.get("enabled", True)
    }
