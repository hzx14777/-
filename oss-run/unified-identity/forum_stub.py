"""警院论坛账号库替身（本地演示用）。

正式环境：论坛 v2.2.0 位于 127.0.0.1:9088，账号在 answer.db(user) / account.db(registered_account)，
由论坛自身提供 POST /answer/api/v1/account/verify 的只读核对接口。
本文件是**等价替身**：仅用于本机复现与验收，不改变「论坛是唯一身份中心」的定位——
账号、口令只存在于本库，统一账号服务不保存、不签发、不改写口令。

关键点：
- 服务期以 `mode=ro` 打开数据库，任何写操作在 SQLite 层即失败（结构性只读，不依赖自觉）；
- 只做 SELECT，不写 last_login_date、不写登录态缓存（验收用例 I05 比对指纹）；
- 校验内部签名 internal.forum.secret，拒绝非回环对端。
"""
from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

from config import DATA_DIR, load_config, load_secrets
from signing import internal_sign, now_str

FORUM_DB = DATA_DIR / "forum_source.db"

# 演示口令：正式环境仅 admin 口令已知；其余为替身演示口令，不具权威性
DEMO_PASSWORD = "Yj@2026"

SEED_ACCOUNTS = [
    # uid, username, display_name, email, role, status, source, student_no
    ("1", "admin", "admin", "admin@jspi.edu.cn", "admin", "active", "legacy", None),
    ("4", "zhangtongxue", "张同学", "zhangtongxue@jspi.edu.cn", "student", "active", "legacy", "2023010104"),
    ("5", "litongxue", "李同学", "litongxue@jspi.edu.cn", "student", "active", "legacy", "2023010105"),
    ("7", "oyu", "oyu", "oyu@jspi.edu.cn", "student", "active", "registered", None),
    ("8", "bin", "bin", "bin@jspi.edu.cn", "student", "active", "registered", None),
]
GHOST_UID = "6"   # 主库账号已注销，仅保留历史业务数据引用


def _hash_password(password: str, salt: str) -> str:
    return hashlib.sha256((salt + password).encode("utf-8")).hexdigest()


def seed() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(FORUM_DB)
    try:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS user (
                id INTEGER PRIMARY KEY,
                username TEXT NOT NULL UNIQUE,
                display_name TEXT,
                email TEXT,
                role TEXT,
                status TEXT,
                account_source TEXT,
                student_no TEXT,
                created_at TEXT
            );
            CREATE TABLE IF NOT EXISTS registered_account (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL,
                username TEXT NOT NULL,
                email TEXT,
                salt TEXT NOT NULL,
                password_hash TEXT NOT NULL,
                registered_at TEXT,
                last_login_date TEXT
            );
            CREATE TABLE IF NOT EXISTS business_data_ref (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER,
                table_name TEXT,
                row_pk TEXT,
                note TEXT
            );
        """)
        for uid, username, display, email, role, status, source, student_no in SEED_ACCOUNTS:
            conn.execute(
                "INSERT OR IGNORE INTO user (id, username, display_name, email, role, status,"
                " account_source, student_no, created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))",
                (int(uid), username, display, email, role, status, source, student_no))
            salt = os.urandom(8).hex()
            conn.execute(
                "INSERT OR IGNORE INTO registered_account (user_id, username, email, salt,"
                " password_hash, registered_at) VALUES (?,?,?,?,?,datetime('now'))",
                (int(uid), username, email, salt, _hash_password(DEMO_PASSWORD, salt)))
        # 历史残留：uid=6 账号已注销，但两条业务数据仍引用
        conn.execute("INSERT OR IGNORE INTO business_data_ref (user_id, table_name, row_pk, note)"
                     " VALUES (?,?,?,?)",
                     (6, "activity", "48", "主库账号已注销，业务数据仍引用，需管理员核身"))
        conn.execute("INSERT OR IGNORE INTO business_data_ref (user_id, table_name, row_pk, note)"
                     " VALUES (?,?,?,?)",
                     (6, "user_notification_config", "3", "同上"))
        conn.commit()
    finally:
        conn.close()


def _ro() -> sqlite3.Connection:
    conn = sqlite3.connect(f"file:{FORUM_DB.as_posix()}?mode=ro", uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


def account_fingerprint() -> str:
    """账号数据指纹：验收前后必须一致（证明零改动）。"""
    conn = _ro()
    try:
        rows = conn.execute(
            "SELECT id, username, display_name, email, role, status, account_source,"
            " student_no FROM user ORDER BY id").fetchall()
        regs = conn.execute(
            "SELECT user_id, username, email, salt, password_hash, last_login_date"
            " FROM registered_account ORDER BY id").fetchall()
    finally:
        conn.close()
    payload = json.dumps([[dict(r) for r in rows], [dict(r) for r in regs]],
                         ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def verify_credentials(login: str, password: str) -> dict | None:
    """只读核对：命中返回账号信息，未命中返回 None。"""
    conn = _ro()
    try:
        row = conn.execute(
            """SELECT u.id, u.username, u.display_name, u.email, u.role, u.status,
                      u.account_source, u.student_no, r.salt, r.password_hash
                 FROM user u JOIN registered_account r ON r.user_id = u.id
                WHERE lower(u.username) = lower(?) OR lower(u.email) = lower(?)
                LIMIT 1""", (login.strip(), login.strip())).fetchone()
        if row is None:
            return None
        if row["status"] != "active":
            return None
        if _hash_password(password or "", row["salt"]) != row["password_hash"]:
            return None
        return {
            "user_id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "email": row["email"],
            "role": row["role"],
            "status": row["status"],
            "account_source": row["account_source"],
            "student_no": row["student_no"],
            "source_table": "user",
            "source_row_id": str(row["id"]),
        }
    finally:
        conn.close()


def list_accounts() -> list[dict]:
    conn = _ro()
    try:
        rows = conn.execute(
            "SELECT id, username, display_name, email, role, status, account_source, student_no"
            " FROM user ORDER BY id").fetchall()
    finally:
        conn.close()
    return [{
        "user_id": r["id"],
        "username": r["username"],
        "display_name": r["display_name"],
        "email": r["email"],
        "role": r["role"],
        "status": r["status"],
        "account_source": r["account_source"],
        "student_no": r["student_no"],
        "source_table": "user",
        "source_row_id": str(r["id"]),
    } for r in rows]


class ForumHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "jingyuan-forum/2.2.0"

    cfg = load_config()
    secrets_data = load_secrets(cfg)

    def log_message(self, fmt, *args):  # 静默，避免口令相关行被日志记录
        sys.stderr.write("[forum] %s %s\n" % (self.address_string(), fmt % args))

    # ---------------- 公共 ----------------
    def _send(self, code: int, payload: dict):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _gate(self) -> bool:
        """回环对端 + 七头内部签名。"""
        if self.client_address[0] not in ("127.0.0.1", "::1"):
            self._send(403, {"code": 40303, "message": "非回环对端", "data": None})
            return False
        values = [self.headers.get(h, "") for h in ("X-User-Id", "X-User-Role", "X-Client-Id",
                                                   "X-Token-Exp", "X-Request-Id",
                                                   "X-Auth-Mode", "X-Timestamp")]
        expect = internal_sign(self.secrets_data["internal_forum_secret"], values)
        if expect != self.headers.get("X-Internal-Sign", ""):
            self._send(403, {"code": 40303, "message": "内部签名校验失败", "data": None})
            return False
        return True

    def _body(self) -> bytes:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        return self.rfile.read(length) if length > 0 else b""

    # ---------------- 路由 ----------------
    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/healthz":
            self._send(200, {"status": "UP", "role": "forum-authority", "db": FORUM_DB.name,
                             "readonly": True, "at": now_str()})
            return
        if not self._gate():
            return
        if path == self.cfg["forum_account_list_path"]:
            self._send(200, {"code": 200, "message": "ok", "data": {"accounts": list_accounts()}})
            return
        self._send(404, {"code": 40400, "message": "not found", "data": None})

    def do_POST(self):
        path = urlparse(self.path).path
        body = self._body()
        if not self._gate():
            return
        if path == self.cfg["forum_verify_path"]:
            try:
                payload = json.loads(body or b"{}")
            except json.JSONDecodeError:
                self._send(400, {"code": 40001, "message": "请求体非法", "data": None})
                return
            login = str(payload.get("login") or payload.get("username") or "").strip()
            password = str(payload.get("password") or "")
            if not login or not password:
                self._send(401, {"code": 40104, "message": "账号确认失败", "data": None})
                return
            info = verify_credentials(login, password)
            if info is None:
                # 账号不存在与密码错同形，防枚举
                self._send(401, {"code": 40104, "message": "账号确认失败", "data": None})
                return
            self._send(200, {"code": 200, "message": "ok", "data": info})
            return
        self._send(404, {"code": 40400, "message": "not found", "data": None})


def serve(port: int | None = None) -> ThreadingHTTPServer:
    cfg = load_config()
    seed()
    httpd = ThreadingHTTPServer(("127.0.0.1", port or 9088), ForumHandler)
    httpd.daemon_threads = True
    return httpd


if __name__ == "__main__":
    seed()
    print(f"论坛权威源替身 127.0.0.1:9088（只读） 指纹={account_fingerprint()[:16]}")
    serve().serve_forever()
