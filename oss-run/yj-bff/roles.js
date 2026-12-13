/**
 * 角色 → 权限点映射（单一数据源）
 *
 * 服务端鉴权、账号创建脚本、前端菜单过滤都以此为准，避免多处各写一份导致越权或漏权。
 * §8.2：学生只读自己的学习/考试数据；教师可命题、组卷、推送成绩；阅卷仅在管理员端开放，管理员另增题库、分类、审计、账号查看。
 */
const ROLE_PERMISSIONS = {
  student: ['course:read', 'chapter:read', 'exam:read', 'exam:submit', 'record:read', 'wrongbook:manage', 'admission:read'],
  /* 教师端收敛为「查看学生考试情况 + 考试成绩」只读视图（2026-12-13）：
     保留 考试管理(exam:manage)、分析看板(stats:read)、成绩中心(stats:read+score:push)、
     成绩单(record:read)、考试详情(exam:read/course:read/chapter:read)。
     移除 错题本、AI 命题/题库、文档库、考试发布、答题、准入资格等与查看无关的权限，
     直接调旧接口也会被后端 need() 拒绝，前端同步移除菜单与路由。 */
  teacher: ['course:read', 'chapter:read', 'exam:read', 'record:read',
    'exam:manage', 'stats:read', 'score:push'],
  /* 阅卷/改卷只在管理员端开放（grading:manage）；教师端菜单、路由与接口均按此权限点判断 */
  admin: ['course:read', 'chapter:read', 'exam:read', 'exam:submit', 'record:read', 'wrongbook:manage', 'admission:read',
    'grading:manage', 'score:push', 'question:read', 'question:create', 'question:review', 'exam:manage', 'stats:read', 'job:manage',
    'doclib:read', 'doclib:compose', 'bank:manage',
    'audit:read', 'event:read', 'outbox:manage', 'user:read',
    /* 账号写入（批量导入/建号/改角色）：与 user:read（只读查看）分开，避免「能看名单」等于「能改账号」 */
    'user:manage']
};

const ROLES = Object.keys(ROLE_PERMISSIONS);

/** 角色中文名，用于审计与界面 */
const ROLE_LABEL = { student: '学生', teacher: '教师', admin: '管理员' };

module.exports = { ROLE_PERMISSIONS, ROLES, ROLE_LABEL };
