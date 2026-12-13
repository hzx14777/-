-- ============================================================================
-- 警院统一账号体系 · 身份映射库 identity.db
-- 依据：《警院论坛统一账号体系与跨平台登录 uid 返回规则》v1.0 第三节
-- 结构：7 表 / 3 视图 / 6 触发器；PRAGMA foreign_keys=ON
-- 硬约束：本库不含任何口令、口令摘要、token；forum_uid 为唯一身份键
-- ============================================================================

PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

-- ---------------------------------------------------------------------------
-- 1. uid_account_map —— 全量 uid 账号映射表（一人一行，论坛 answer.db.user 的投影）
--    注意：没有任何平台侧标识列（platform_user_id / local_user_id / sub / openid）
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS uid_account_map (
    forum_uid            TEXT PRIMARY KEY
        CHECK (length(forum_uid) BETWEEN 1 AND 20
           AND forum_uid GLOB '[0-9]*'
           AND forum_uid NOT GLOB '*[^0-9]*'
           AND (length(forum_uid) = 1 OR substr(forum_uid, 1, 1) <> '0')),
    username             TEXT NOT NULL,
    username_norm        TEXT NOT NULL,          -- 小写去空，唯一索引
    display_name         TEXT,
    email                TEXT,
    email_norm           TEXT,                  -- 小写去空，唯一索引（可空）
    student_no           TEXT,                  -- 学号/工号：唯一但不得作关联键
    role                 TEXT NOT NULL DEFAULT 'student',
    account_status       TEXT NOT NULL DEFAULT 'active'
        CHECK (account_status IN ('active', 'disabled', 'unresolved')),
    account_source       TEXT NOT NULL DEFAULT 'legacy'
        CHECK (account_source IN ('legacy', 'registered', 'ghost')),
    -- 溯源三元组 + 指纹 + 同步批次（R11）
    source_db            TEXT NOT NULL,
    source_table         TEXT NOT NULL,
    source_row_id        TEXT NOT NULL,
    identity_fingerprint TEXT NOT NULL,
    sync_batch           TEXT NOT NULL,
    requires_remediation INTEGER NOT NULL DEFAULT 0
        CHECK (requires_remediation IN (0, 1)),
    created_at           TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at           TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_uid_map_username ON uid_account_map (username_norm);
CREATE UNIQUE INDEX IF NOT EXISTS ux_uid_map_email    ON uid_account_map (email_norm);
CREATE UNIQUE INDEX IF NOT EXISTS ux_uid_map_student  ON uid_account_map (student_no);

-- 说明：映射表本身没有、也不允许新增任何平台侧独立标识列（结构层由
--       verify_identity.py 的 A 组用例按 PRAGMA table_info 逐列断言）。

-- ---------------------------------------------------------------------------
-- 2. platform_account_profile —— 各平台业务关联表，主键 (platform, forum_uid)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS platform_account_profile (
    platform      TEXT NOT NULL,
    forum_uid     TEXT NOT NULL,
    platform_role TEXT,
    permissions   TEXT,                          -- JSON 数组，业务权限
    extra         TEXT,                          -- JSON 业务属性（键名受 CHECK 黑名单约束）
    updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    PRIMARY KEY (platform, forum_uid),
    FOREIGN KEY (forum_uid) REFERENCES uid_account_map (forum_uid)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    -- 平台属性里不得夹带任何平台侧独立标识（R3）
    CHECK (extra IS NULL OR (
              instr(lower(extra), 'platform_user_id') = 0
          AND instr(lower(extra), 'local_user_id')    = 0
          AND instr(lower(extra), 'platform_uid')     = 0
          AND instr(lower(extra), 'openid')           = 0
          AND instr(lower(extra), 'user_id')          = 0))
);

-- ---------------------------------------------------------------------------
-- 3. biz_record —— 平台业务数据，forum_uid 非空 + 外键 RESTRICT
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS biz_record (
    biz_id       TEXT PRIMARY KEY,
    forum_uid    TEXT NOT NULL CHECK (length(trim(forum_uid)) > 0),
    platform     TEXT NOT NULL,
    biz_type     TEXT NOT NULL,
    source_table TEXT NOT NULL,
    source_pk    TEXT NOT NULL,
    title        TEXT,
    payload      TEXT,
    occurred_at  TEXT,
    source_digest TEXT,
    created_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY (forum_uid) REFERENCES uid_account_map (forum_uid)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    UNIQUE (platform, biz_type, source_table, source_pk)
);

CREATE INDEX IF NOT EXISTS ix_biz_uid ON biz_record (forum_uid);
CREATE INDEX IF NOT EXISTS ix_biz_platform ON biz_record (platform, biz_type);

-- ---------------------------------------------------------------------------
-- 4. uid_reservation —— uid 号段登记，防止复用
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS uid_reservation (
    forum_uid  TEXT PRIMARY KEY
        CHECK (length(forum_uid) BETWEEN 1 AND 20
           AND forum_uid GLOB '[0-9]*'
           AND forum_uid NOT GLOB '*[^0-9]*'
           AND (length(forum_uid) = 1 OR substr(forum_uid, 1, 1) <> '0')),
    status     TEXT NOT NULL CHECK (status IN ('allocated', 'retired_no_data', 'unresolved')),
    note       TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- ---------------------------------------------------------------------------
-- 5. identity_conflict —— 冲突只登记不静默覆盖
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS identity_conflict (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    kind        TEXT NOT NULL,               -- username_collision / email_collision / trace_mismatch ...
    forum_uid   TEXT,
    detail      TEXT NOT NULL,
    detected_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    resolved    INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1))
);

-- ---------------------------------------------------------------------------
-- 6/7. 双哈希链审计
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS identity_audit (
    seq      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts       TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    action   TEXT NOT NULL,                  -- sync / profile_update / biz_insert / mapping_add ...
    forum_uid TEXT,
    platform TEXT,
    detail   TEXT,
    prev_hash TEXT NOT NULL,
    row_hash  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_audit (
    seq       INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    request_id TEXT NOT NULL,
    platform  TEXT NOT NULL,
    forum_uid TEXT,                           -- 失败时为 NULL，绝不填替代标识
    username  TEXT,
    result    TEXT NOT NULL CHECK (result IN ('success', 'failed')),
    reason    TEXT,
    client_ip TEXT,
    uid_source TEXT,
    prev_hash TEXT NOT NULL,
    row_hash  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_login_audit_uid ON login_audit (forum_uid);

-- ===========================================================================
-- 视图
-- ===========================================================================

DROP VIEW IF EXISTS v_uid_map_full;
CREATE VIEW v_uid_map_full AS
SELECT m.forum_uid,
       m.username,
       m.display_name,
       m.email,
       m.student_no,
       m.role,
       m.account_status,
       m.account_source,
       m.source_db || '.' || m.source_table || '#' || m.source_row_id AS trace,
       m.sync_batch,
       m.requires_remediation,
       (SELECT COUNT(*) FROM biz_record b WHERE b.forum_uid = m.forum_uid)      AS biz_count,
       (SELECT COUNT(*) FROM platform_account_profile p
         WHERE p.forum_uid = m.forum_uid)                                       AS platform_count,
       COALESCE((SELECT group_concat(p.platform, ',') FROM platform_account_profile p
                  WHERE p.forum_uid = m.forum_uid), '')                         AS platforms,
       r.status AS reservation_status
FROM uid_account_map m
LEFT JOIN uid_reservation r ON r.forum_uid = m.forum_uid
ORDER BY CAST(m.forum_uid AS INTEGER);

DROP VIEW IF EXISTS v_uid_business_flat;
CREATE VIEW v_uid_business_flat AS
SELECT b.forum_uid,
       m.username,
       m.display_name,
       m.role,
       b.biz_id,
       b.platform,
       b.biz_type,
       b.source_table,
       b.source_pk,
       b.title,
       b.occurred_at,
       b.source_digest
FROM biz_record b
JOIN uid_account_map m ON m.forum_uid = b.forum_uid
ORDER BY CAST(b.forum_uid AS INTEGER), b.biz_type, b.source_pk;

DROP VIEW IF EXISTS v_integrity_check;
CREATE VIEW v_integrity_check AS
SELECT 'BIZ_EMPTY_UID' AS check_id, 'error' AS severity,
       '存在 forum_uid 为空的业务数据' AS detail,
       COUNT(*) AS cnt
  FROM biz_record WHERE forum_uid IS NULL OR trim(forum_uid) = ''
UNION ALL
SELECT 'BIZ_ORPHAN_UID', 'error', '业务数据指向未登记 uid', COUNT(*)
  FROM biz_record b
 WHERE NOT EXISTS (SELECT 1 FROM uid_account_map m WHERE m.forum_uid = b.forum_uid)
UNION ALL
SELECT 'BIZ_GHOST_UID', 'warn', '业务数据挂在非 active 账号（历史残留，需核身处置）', COUNT(*)
  FROM biz_record b
  JOIN uid_account_map m ON m.forum_uid = b.forum_uid
 WHERE m.account_status <> 'active'
UNION ALL
SELECT 'MAP_NOT_RESERVED', 'error', '映射行未在 uid 号段登记', COUNT(*)
  FROM uid_account_map m
 WHERE NOT EXISTS (SELECT 1 FROM uid_reservation r WHERE r.forum_uid = m.forum_uid)
UNION ALL
SELECT 'RESERVATION_ORPHAN', 'warn', '号段登记为 allocated 但无映射行', COUNT(*)
  FROM uid_reservation r
 WHERE r.status = 'allocated'
   AND NOT EXISTS (SELECT 1 FROM uid_account_map m WHERE m.forum_uid = r.forum_uid)
UNION ALL
SELECT 'PROFILE_ORPHAN', 'error', '平台关联指向未登记 uid', COUNT(*)
  FROM platform_account_profile p
 WHERE NOT EXISTS (SELECT 1 FROM uid_account_map m WHERE m.forum_uid = p.forum_uid)
UNION ALL
SELECT 'CONFLICT_OPEN', 'warn', '未处置的身份冲突登记', COUNT(*)
  FROM identity_conflict WHERE resolved = 0
UNION ALL
SELECT 'MAP_MISSING_TRACE', 'error', '映射行缺少溯源/指纹/批次', COUNT(*)
  FROM uid_account_map
 WHERE source_db = '' OR source_table = '' OR source_row_id = ''
    OR identity_fingerprint = '' OR sync_batch = ''
UNION ALL
SELECT 'MAP_UNRESOLVED_NO_NOTE', 'warn', 'unresolved 映射缺少处置说明', COUNT(*)
  FROM uid_account_map m
  LEFT JOIN uid_reservation r ON r.forum_uid = m.forum_uid
 WHERE m.account_status = 'unresolved' AND (r.note IS NULL OR r.note = '');

-- ===========================================================================
-- 触发器（6 个硬约束）
-- ===========================================================================

-- 1) forum_uid 不可变（R5）
CREATE TRIGGER IF NOT EXISTS trg_uid_immutable
BEFORE UPDATE OF forum_uid ON uid_account_map
WHEN NEW.forum_uid <> OLD.forum_uid
BEGIN
    SELECT RAISE(ABORT, 'R5: forum_uid 不可修改');
END;

-- 2) 仍被业务数据/平台关联引用的映射行不可删（R5/R9）
CREATE TRIGGER IF NOT EXISTS trg_uid_no_delete_referenced
BEFORE DELETE ON uid_account_map
WHEN EXISTS (SELECT 1 FROM biz_record b WHERE b.forum_uid = OLD.forum_uid)
  OR EXISTS (SELECT 1 FROM platform_account_profile p WHERE p.forum_uid = OLD.forum_uid)
BEGIN
    SELECT RAISE(ABORT, 'R5/R9: 映射行仍被业务数据或平台关联引用，禁止删除');
END;

-- 3) 业务数据不得空 uid、不得指向未登记 uid（R9）
CREATE TRIGGER IF NOT EXISTS trg_biz_uid_required
BEFORE INSERT ON biz_record
BEGIN
    SELECT CASE
        WHEN NEW.forum_uid IS NULL OR trim(NEW.forum_uid) = ''
            THEN RAISE(ABORT, 'R9: 业务数据必须携带 forum_uid')
        WHEN NOT EXISTS (SELECT 1 FROM uid_account_map m WHERE m.forum_uid = NEW.forum_uid)
            THEN RAISE(ABORT, 'R9: forum_uid 未在映射表登记')
    END;
END;

-- 4) 业务数据不得改绑到另一个 uid（R9）
CREATE TRIGGER IF NOT EXISTS trg_biz_no_rebind
BEFORE UPDATE OF forum_uid ON biz_record
WHEN NEW.forum_uid <> OLD.forum_uid
BEGIN
    SELECT RAISE(ABORT, 'R9: 业务数据禁止改绑 forum_uid');
END;

-- 5) 平台关联不得指向未登记 uid（R10）
CREATE TRIGGER IF NOT EXISTS trg_profile_uid_registered
BEFORE INSERT ON platform_account_profile
WHEN NOT EXISTS (SELECT 1 FROM uid_account_map m WHERE m.forum_uid = NEW.forum_uid)
BEGIN
    SELECT RAISE(ABORT, 'R10: 平台关联指向未登记 uid');
END;

-- 6) 平台关联不得写入平台侧独立标识（R3）
CREATE TRIGGER IF NOT EXISTS trg_profile_no_platform_id
BEFORE UPDATE ON platform_account_profile
WHEN NEW.forum_uid <> OLD.forum_uid
  OR (NEW.extra IS NOT NULL AND (
         instr(lower(NEW.extra), 'platform_user_id') > 0
      OR instr(lower(NEW.extra), 'local_user_id')    > 0
      OR instr(lower(NEW.extra), 'platform_uid')     > 0
      OR instr(lower(NEW.extra), 'openid')           > 0
      OR instr(lower(NEW.extra), 'user_id')          > 0))
BEGIN
    SELECT RAISE(ABORT, 'R3/R10: 平台关联禁止改绑 uid 或写入平台侧独立标识');
END;
