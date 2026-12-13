"""identity.db 存储层：连接、审计哈希链、完整性校验、导出。

约束：本模块不保存、不读取任何口令；login_audit 只记录登录结果与 uid。
"""
from __future__ import annotations

import csv
import hashlib
import json
import sqlite3
from pathlib import Path

from config import DATA_DIR, EXPORT_DIR, ROOT
from signing import chain_hash, now_str

DB_PATH = DATA_DIR / "identity.db"
SCHEMA_PATH = ROOT / "schema.sql"


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def init_schema() -> None:
    conn = connect()
    try:
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
    finally:
        conn.close()


def uid_ok(value) -> bool:
    s = str(value if value is not None else "")
    return s.isdigit() and s == str(int(s)) and len(s) <= 20


def norm(value) -> str:
    return (value or "").strip().lower()


# --------------------------------------------------------------------------
# 哈希链审计
# --------------------------------------------------------------------------
IDENTITY_AUDIT_FIELDS = ("ts", "action", "forum_uid", "platform", "detail")
LOGIN_AUDIT_FIELDS = ("ts", "request_id", "platform", "forum_uid", "username",
                      "result", "reason", "client_ip", "uid_source")


def _append(conn, table: str, fields: tuple, values: tuple) -> str:
    row = conn.execute(f"SELECT row_hash FROM {table} ORDER BY seq DESC LIMIT 1").fetchone()
    prev = row["row_hash"] if row else "GENESIS"
    ts = values[0]
    row_hash = chain_hash(prev, (ts,) + tuple(values[1:]))
    cols = ", ".join(fields) + ", prev_hash, row_hash"
    marks = ", ".join(["?"] * (len(fields) + 2))
    conn.execute(f"INSERT INTO {table} ({cols}) VALUES ({marks})",
                 tuple(values) + (prev, row_hash))
    return row_hash


def audit_identity(conn, action: str, forum_uid=None, platform=None, detail=None) -> str:
    return _append(conn, "identity_audit", IDENTITY_AUDIT_FIELDS,
                   (now_str(), action, forum_uid, platform, detail))


def audit_login(conn, request_id: str, platform: str, forum_uid, username,
                result: str, reason, client_ip) -> str:
    return _append(conn, "login_audit", LOGIN_AUDIT_FIELDS,
                   (now_str(), request_id, platform, forum_uid, username,
                    result, reason, client_ip, "forum" if result == "success" else ""))


def verify_chain(table: str) -> dict:
    """逐行重算哈希链，返回 {ok, total, broken_seq}。"""
    conn = connect()
    try:
        rows = conn.execute(f"SELECT * FROM {table} ORDER BY seq").fetchall()
    finally:
        conn.close()
    prev = "GENESIS"
    for row in rows:
        fields = IDENTITY_AUDIT_FIELDS if table == "identity_audit" else LOGIN_AUDIT_FIELDS
        expect = chain_hash(prev, tuple(row[f] for f in fields))
        if expect != row["row_hash"] or row["prev_hash"] != prev:
            return {"ok": False, "total": len(rows), "broken_seq": row["seq"]}
        prev = row["row_hash"]
    return {"ok": True, "total": len(rows), "broken_seq": None}


# --------------------------------------------------------------------------
# 查询
# --------------------------------------------------------------------------
def get_map(conn, forum_uid: str):
    return conn.execute(
        "SELECT * FROM uid_account_map WHERE forum_uid = ?", (str(forum_uid),)).fetchone()


def find_map_by_login(conn, login: str):
    key = norm(login)
    return conn.execute(
        """SELECT * FROM uid_account_map
            WHERE username_norm = ? OR (email_norm IS NOT NULL AND email_norm = ?)
               OR (student_no IS NOT NULL AND student_no = ?)
            LIMIT 1""", (key, key, login.strip())).fetchone()


def integrity_rows() -> list[dict]:
    conn = connect()
    try:
        rows = conn.execute("SELECT * FROM v_integrity_check ORDER BY check_id").fetchall()
    finally:
        conn.close()
    return [dict(r) for r in rows]


def stats() -> dict:
    conn = connect()
    try:
        q = lambda sql: conn.execute(sql).fetchone()[0]
        return {
            "map_rows": q("SELECT COUNT(*) FROM uid_account_map"),
            "active_people": q("SELECT COUNT(*) FROM uid_account_map WHERE account_status='active'"),
            "unresolved_rows": q("SELECT COUNT(*) FROM uid_account_map WHERE account_status='unresolved'"),
            "platform_profiles": q("SELECT COUNT(*) FROM platform_account_profile"),
            "biz_records": q("SELECT COUNT(*) FROM biz_record"),
            "reservations": q("SELECT COUNT(*) FROM uid_reservation"),
            "conflicts": q("SELECT COUNT(*) FROM identity_conflict"),
            "identity_audit": q("SELECT COUNT(*) FROM identity_audit"),
            "login_audit": q("SELECT COUNT(*) FROM login_audit"),
        }
    finally:
        conn.close()


# --------------------------------------------------------------------------
# 导出
# --------------------------------------------------------------------------
def export_all() -> dict:
    EXPORT_DIR.mkdir(parents=True, exist_ok=True)
    conn = connect()
    try:
        map_rows = [dict(r) for r in conn.execute("SELECT * FROM v_uid_map_full").fetchall()]
        biz_rows = [dict(r) for r in conn.execute("SELECT * FROM v_uid_business_flat").fetchall()]
        profiles = [dict(r) for r in conn.execute(
            "SELECT * FROM platform_account_profile ORDER BY platform, CAST(forum_uid AS INTEGER)").fetchall()]
        reservations = [dict(r) for r in conn.execute(
            "SELECT * FROM uid_reservation ORDER BY CAST(forum_uid AS INTEGER)").fetchall()]
        audits = [dict(r) for r in conn.execute(
            "SELECT seq, ts, action, forum_uid, platform, detail, row_hash FROM identity_audit ORDER BY seq").fetchall()]
        logins = [dict(r) for r in conn.execute(
            "SELECT seq, ts, request_id, platform, forum_uid, username, result, reason, row_hash FROM login_audit ORDER BY seq").fetchall()]
        raw = [dict(r) for r in conn.execute("SELECT * FROM uid_account_map ORDER BY CAST(forum_uid AS INTEGER)").fetchall()]
    finally:
        conn.close()

    _write_csv(EXPORT_DIR / "uid_account_map.csv", map_rows)
    _write_csv(EXPORT_DIR / "uid_business_flat.csv", biz_rows)
    (EXPORT_DIR / "uid_account_map.json").write_text(json.dumps({
        "generated_at": now_str(),
        "integrity": integrity_rows(),
        "stats": stats(),
        "rows": map_rows,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (EXPORT_DIR / "uid_account_map_extras.json").write_text(json.dumps({
        "profiles": profiles,
        "reservations": reservations,
        "identity_audit": audits,
        "login_audit": logins,
    }, ensure_ascii=False, indent=2), encoding="utf-8")
    (EXPORT_DIR / "uid_account_map.sql").write_text(_to_sql(raw), encoding="utf-8")

    manifest = {}
    for f in sorted(EXPORT_DIR.iterdir()):
        if f.is_file() and f.name != "manifest.json":
            manifest[f.name] = hashlib.sha256(f.read_bytes()).hexdigest()
    (EXPORT_DIR / "manifest.json").write_text(
        json.dumps({"generated_at": now_str(), "files": manifest},
                   ensure_ascii=False, indent=2), encoding="utf-8")
    return {"files": list(manifest), "biz_rows": len(biz_rows), "map_rows": len(map_rows)}


def _write_csv(path: Path, rows: list[dict]) -> None:
    if not rows:
        path.write_text("", encoding="utf-8-sig")
        return
    with path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()))
        writer.writeheader()
        writer.writerows(rows)


def _to_sql(rows: list[dict]) -> str:
    def lit(v):
        if v is None:
            return "NULL"
        if isinstance(v, (int, float)):
            return str(v)
        return "'" + str(v).replace("'", "''") + "'"

    out = ["-- 可重放 INSERT：不覆盖已有映射（INSERT OR IGNORE）",
           "PRAGMA foreign_keys = ON;", ""]
    for r in rows:
        cols = ", ".join(r.keys())
        vals = ", ".join(lit(v) for v in r.values())
        out.append(f"INSERT OR IGNORE INTO uid_account_map ({cols}) VALUES ({vals});")
    return "\n".join(out) + "\n"
