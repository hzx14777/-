/** 接口层：路径与字段命名与 OpenAPI 文档（docs/openapi.yaml）保持一致（§10.4 接口文档为联调唯一依据） */
import { api, streamApi } from './request';

export const endpoints = {
  health: () => api('/api/v1/health'),
  meta: () => api('/api/v1/meta'),
  me: () => api('/api/v1/me'),

  /* platform=app（P1-10）：返回 App 回跳白名单里的 redirect_uri（自定义 scheme），state 记录来源平台 */
  ssoUrl: (redirect: string, quick = false, platform: 'app' | 'web' = 'web') =>
    api(`/api/v1/sso/url?redirect=${encodeURIComponent(redirect)}${quick ? '&quick=1' : ''}${platform === 'app' ? '&platform=app' : ''}`),
  ssoExchange: (code: string, state: string) => api('/api/v1/sso/exchange', { method: 'POST', body: { code, state } }),
  /** 谷歌登录配置摘要（不含 secret），用于按钮状态与未配置时的指引 */
  googleConfig: () => api('/api/v1/auth/google/config'),
  /** 谷歌回调后的一次性票据换平台令牌 */
  googleExchange: (ticket: string) => api('/api/v1/auth/google/exchange', { method: 'POST', body: { ticket } }),
  logout: () => api('/api/v1/auth/logout', { method: 'POST', body: {} }),

  hall: () => api('/api/v1/hall'),
  admissions: (page = 1, pageSize = 20) => api(`/api/v1/admissions?page=${page}&pageSize=${pageSize}`),
  exam: (id: string) => api(`/api/v1/exams/${id}`),
  /** 学员开考进度名单（教师/管理员）：按考试看全班学习进度与三类进度分组 */
  examAdmission: (id: string) => api(`/api/v1/exams/${id}/admission`),
  startAttempt: (examId: string) => api(`/api/v1/exams/${examId}/attempts`, { method: 'POST' }),
  attempt: (id: string) => api(`/api/v1/attempts/${id}`),
  saveAnswers: (id: string, answers: Record<string, any>) => api(`/api/v1/attempts/${id}/answers`, { method: 'PATCH', body: { answers } }),
  pushEvents: (id: string, events: any[]) => api(`/api/v1/attempts/${id}/events`, { method: 'POST', body: { events } }),
  submitAttempt: (id: string, answers: Record<string, any>) => api(`/api/v1/attempts/${id}/submit`, { method: 'POST', body: { answers } }),
  attemptResult: (id: string) => api(`/api/v1/attempts/${id}/result`),

  records: (page = 1, pageSize = 20) => api(`/api/v1/records?page=${page}&pageSize=${pageSize}`),
  wrongBook: () => api('/api/v1/wrong-book'),
  masterWrong: (qid: string, mastered: boolean) => api('/api/v1/wrong-book/master', { method: 'POST', body: { qid, mastered } }),

  courses: (page = 1, pageSize = 50) => api(`/api/v1/courses?page=${page}&pageSize=${pageSize}`),
  chapter: (id: string) => api(`/api/v1/chapters/${id}`),
  createJob: (body: any) => api('/api/v1/ai/jobs', { method: 'POST', body }),
  job: (id: string) => api(`/api/v1/ai/jobs/${id}`),
  reviewJob: (id: string, body: any) => api(`/api/v1/ai/jobs/${id}/review`, { method: 'POST', body }),

  aiBankSummary: () => api('/api/v1/ai-bank/summary'),
  aiBankQuestions: (query: string) => api(`/api/v1/ai-bank/questions?${query}`),
  setAiBankStatus: (id: string, status: string) =>
    api(`/api/v1/ai-bank/questions/${id}/status`, { method: 'POST', body: { status } }),
  createQuestion: (body: any) => api('/api/v1/ai-bank/questions', { method: 'POST', body }),
  updateQuestion: (id: string, body: any) => api(`/api/v1/ai-bank/questions/${id}`, { method: 'PATCH', body }),
  deleteQuestion: (id: string) => api(`/api/v1/ai-bank/questions/${id}`, { method: 'DELETE' }),

  /**
   * 课程目录只读引用（§3 职责边界：课程与章节内容由自学平台维护，考试平台不提供增删改）
   * 对应 §11.1「通过公开 API 查询，不直接读其他平台库」
   */
  catalog: () => api('/api/v1/catalog'),

  documents: (query: string) => api(`/api/v1/doclib/documents?${query}`),
  document: (id: string) => api(`/api/v1/doclib/documents/${id}`),
  createDocument: (body: any) => api('/api/v1/doclib/documents', { method: 'POST', body }),
  deleteDocument: (id: string) => api(`/api/v1/doclib/documents/${id}`, { method: 'DELETE' }),
  renameDocument: (id: string, body: any) => api(`/api/v1/doclib/documents/${id}`, { method: 'PATCH', body }),

  publishDocuments: (query: string) => api(`/api/v1/publish/documents?${query}`),
  reviewPublishDoc: (id: string, body: any) => api(`/api/v1/publish/documents/${id}/review`, { method: 'POST', body }),
  publishExam: (id: string, body: any) => api(`/api/v1/publish/documents/${id}/publish`, { method: 'POST', body }),
  publishExams: (query: string) => api(`/api/v1/publish/exams?${query}`),
  deleteExam: (id: string) => api(`/api/v1/exams/${id}`, { method: 'DELETE' }),

  gradingQueue: () => api('/api/v1/grading/queue'),
  gradingDetail: (id: string) => api(`/api/v1/grading/${id}`),
  gradingConfirm: (id: string, items: any[]) => api(`/api/v1/grading/${id}/confirm`, { method: 'POST', body: { items } }),

  /**
   * 成绩中心（教师端）
   * 查询参数：examId / courseId / keyword / passed / from / to / page / pageSize
   * 返回：{ items, summary, page, pageSize, total, schemaVersion, generatedAt }
   */
  teacherScores: (query: string) => api(`/api/v1/teacher/scores?${query}`),
  teacherScore: (id: string) => api(`/api/v1/teacher/scores/${id}`),
  /** 推送到网关 → 实训平台；未配置对端时后端只留痕（status=skipped） */
  teacherPushScores: (body: any) => api('/api/v1/teacher/scores/push', { method: 'POST', body }),
  teacherPushLogs: (query: string) => api(`/api/v1/teacher/scores/push-logs?${query}`),

  stats: (examId: string) => api(`/api/v1/stats/${examId}`),
  papers: (page = 1, pageSize = 50) => api(`/api/v1/papers?page=${page}&pageSize=${pageSize}`),
  exams: (page = 1, pageSize = 50) => api(`/api/v1/exams?page=${page}&pageSize=${pageSize}`),
  setExamStatus: (id: string, status: string) => api(`/api/v1/exams/${id}/status`, { method: 'POST', body: { status } }),

  audit: (page = 1, pageSize = 20) => api(`/api/v1/audit?page=${page}&pageSize=${pageSize}`),
  events: (page = 1, pageSize = 20) => api(`/api/v1/events?page=${page}&pageSize=${pageSize}`),
  outboxRetry: (eventId: string) => api('/api/v1/admin/outbox/retry', { method: 'POST', body: { eventId } }),

  /**
   * 账户批量导入（管理员，user:manage）
   * GET 取 CSV 模板；POST dryRun=1 只校验不落库（预检），dryRun 省略则真实写入。
   * 返回 { dryRun, mode, summary:{total,created,updated,skipped,failed,ok,reasons[]}, items[] }
   */
  accountsImport: (body: any) => api('/api/v1/accounts/import', { method: 'POST', body }),
  accountsImportTemplate: () => api('/api/v1/accounts/import'),

  /* ==================== 管理员端创建学员 / 教师账号 ==================== */
  /** 可选班级目录 + 管理员默认班级（管理员端不另设班级，只选现有班级） */
  v2AdminAccountOptions: () => api('/api/v1/v2/admin/account-options'),
  /** 已创建的学员 / 教师账号列表 */
  v2AdminAccounts: () => api('/api/v1/v2/admin/accounts'),
  /** 创建学员 / 教师账号：学员默认与管理员同班；教师可挂多个班级 */
  v2CreateAdminAccount: (body: {
    name: string;
    account: string;
    role: 'student' | 'teacher';
    classId?: string;
    classIds?: string[];
    password?: string;
  }) => api('/api/v1/v2/admin/accounts', { method: 'POST', body }),

  /* ==================== V2.5 三端移动端核心业务接口 ==================== */
  v2MiddlewareStatus: () => api('/api/v1/v2/middleware/status'),
  v2GetProfile: () => api('/api/v1/v2/profile'),
  v2UpdateProfile: (body: { avatarUrl?: string; bio?: string }) => api('/api/v1/v2/profile', { method: 'POST', body }),
  /** 学员自助修改姓名（仅学员角色可用，服务端同步更新 users / studentsMeta / leaderboard） */
  v2UpdateProfileName: (body: { realName: string }) =>
    api('/api/v1/v2/profile/name', { method: 'POST', body }),
  v2ChangePassword: (body: { oldPassword: string; newPassword: string }) =>
    api('/api/v1/v2/profile/password', { method: 'POST', body }),
  /** 反馈问题：学生 / 教师提交问题反馈给管理员端 */
  v2SubmitFeedback: (body: { content: string; category?: string }) =>
    api('/api/v1/v2/feedback', { method: 'POST', body }),
  /** 反馈问题：本人提交的反馈与管理员回复 */
  v2MyFeedback: () => api('/api/v1/v2/feedback/mine'),
  v2ReadMyFeedbackReplies: () => api('/api/v1/v2/feedback/mine/read', { method: 'POST', body: {} }),
  /** 管理员端反馈问题：全部反馈、未读数与回复/已读 */
  v2AdminFeedback: () => api('/api/v1/v2/admin/feedback'),
  v2ReadAdminFeedback: (id: string) => api(`/api/v1/v2/admin/feedback/${id}/read`, { method: 'POST', body: {} }),
  v2ReplyAdminFeedback: (id: string, reply: string) =>
    api(`/api/v1/v2/admin/feedback/${id}/reply`, { method: 'POST', body: { reply } }),
  v2StudentBanks: () => api('/api/v1/v2/student/banks'),
  v2BankQuestions: (bankId: string, limit = 50) => api(`/api/v1/v2/student/banks/${bankId}/questions?limit=${limit}`),
  v2PracticeSubmit: (
    bankId: string,
    body: { questionId: string; answer: any; checkOnly?: boolean; index?: number; clientAt?: number }
  ) => api(`/api/v1/v2/student/banks/${bankId}/practice`, { method: 'POST', body }),
  /** 刷题会话：保存退出前所在题目与作答 / 草稿，供「继续刷题」恢复进度与做题痕迹 */
  v2PracticeSaveSession: (
    bankId: string,
    body: {
      lastQuestionId?: string;
      lastIndex?: number;
      answers?: Record<string, any>;
      clientAt?: number;
    },
    opts: { keepalive?: boolean; silent?: boolean } = {}
  ) =>
    api(`/api/v1/v2/student/banks/${bankId}/session`, {
      method: 'PUT',
      body,
      keepalive: !!opts.keepalive,
      silent: opts.silent !== false
    }),
  /** 刷题会话：「再刷一轮」时清空本轮做题痕迹（累计练习进度保留） */
  v2PracticeResetSession: (bankId: string) =>
    api(`/api/v1/v2/student/banks/${bankId}/session`, { method: 'DELETE', silent: true }),
  v2WrongRewrites: () => api('/api/v1/v2/student/wrong-rewrites'),
  v2SubmitWrongRewrite: (
    qid: string,
    answer: any,
    meta?: { recordId?: string; sourceType?: string; sourceTitle?: string; checkOnly?: boolean }
  ) =>
    api(`/api/v1/v2/student/wrong-rewrites/${qid}/submit`, {
      method: 'POST',
      body: { answer, ...(meta || {}) }
    }),
  v2CheckWrongOverdue: () => api('/api/v1/v2/student/wrong-rewrites/check-overdue', { method: 'POST', body: {} }),
  v2Leaderboard: (query = '') => api(`/api/v1/v2/leaderboard${query ? `?${query}` : ''}`),

  v2ResetMockData: () => api('/api/v1/v2/admin/reset-mock-data', { method: 'POST', body: {} }),
  v2UploadPlanPackage: (body: any) => api('/api/v1/v2/admin/plans/upload', { method: 'POST', body }),
  v2AiGenerateBank: (body: any) => api('/api/v1/v2/admin/ai-generate-bank', { method: 'POST', body }),
  /** 管理端选中题库后自动触发：服务端用自带 Key 调 DeepSeek 评估每题难度（1–5 分），按内容哈希缓存 */
  v2AdminAiDifficulty: (body: { bankId: string; types?: string[]; scope?: 'pool' | 'selected'; questionIds?: string[]; force?: boolean }) =>
    api('/api/v1/v2/admin/ai/difficulty', { method: 'POST', body, silent: true }),
  /** 生成标准周考试卷草稿（不发布）：返回完整题序排布，供管理员调整题序 */
  v2ComposeExamDraft: (body: any) => api('/api/v1/v2/admin/exams/draft', { method: 'POST', body }),
  /** 按管理员确认后的 questionIds 顺序发布试卷（题序固定，不再自动打乱） */
  v2PublishComposedExam: (body: any) => api('/api/v1/v2/admin/exams/publish', { method: 'POST', body }),
  /** 试卷库：列出已生成并移交入库的试卷（默认 active=待发布+已发布；archived 仅已归档） */
  v2PaperLibrary: (status: 'active' | 'draft' | 'published' | 'archived' | 'all' = 'active') =>
    api(`/api/v1/v2/admin/exams/library${status && status !== 'active' ? `?status=${status}` : ''}`),
  /** 试卷库：将「生成试卷」产出的排布移交入库（不发布） */
  v2SavePaperToLibrary: (body: any) => api('/api/v1/v2/admin/exams/library', { method: 'POST', body }),
  /** 试卷库：单份试卷预览（完整题目、选项、答案与解析） */
  v2PaperLibraryDetail: (id: string) => api(`/api/v1/v2/admin/exams/library/${id}`),
  /** 试卷库：发布试卷（学生端收到考试；可设置考试开始 / 截止时间） */
  v2PublishLibraryPaper: (id: string, body: any = {}) =>
    api(`/api/v1/v2/admin/exams/library/${id}/publish`, { method: 'POST', body }),
  /** 试卷库：调整已发布试卷的考试时间（学生端大厅 / 详情 / 答卷截止同步） */
  v2AdjustLibraryPaperTime: (id: string, body: { startAt: string; endAt: string }) =>
    api(`/api/v1/v2/admin/exams/library/${id}/schedule`, { method: 'PATCH', body }),
  /** 试卷库：撤回发布（无答卷时撤下考试并退回待发布） */
  v2WithdrawLibraryPaper: (id: string) =>
    api(`/api/v1/v2/admin/exams/library/${id}/withdraw`, { method: 'POST', body: {} }),
  /** 试卷库：归档试卷（移出正常列表，已发布考试从学生端下架） */
  v2ArchiveLibraryPaper: (id: string) =>
    api(`/api/v1/v2/admin/exams/library/${id}/archive`, { method: 'POST', body: {} }),
  /** 试卷库：撤回归档（恢复到待发布） */
  v2RestoreLibraryPaper: (id: string) =>
    api(`/api/v1/v2/admin/exams/library/${id}/restore`, { method: 'POST', body: {} }),
  /** 试卷库：删除试卷（软删除；已有答卷的试卷不可删除） */
  v2DeleteLibraryPaper: (id: string) =>
    api(`/api/v1/v2/admin/exams/library/${id}`, { method: 'DELETE' }),
  /** 兼容旧调用：直接按默认题序组卷并发布 */
  v2AiComposeExam: (body: any) => api('/api/v1/v2/admin/ai-compose-exam', { method: 'POST', body }),
  v2AdminPublishHub: (opts?: { typeCounts?: boolean }) =>
    api(`/api/v1/v2/admin/publish-hub${opts?.typeCounts ? '?typeCounts=1' : ''}`),
  v2PublishBank: (bankId: string, published = true) =>
    api(`/api/v1/v2/admin/banks/${bankId}/publish`, { method: 'POST', body: { published } }),
  v2PreviewBank: (bankId: string, query = '') =>
    api(`/api/v1/v2/admin/banks/${bankId}/preview${query ? `?${query}` : ''}`),
  v2PreviewExam: (examId: string) => api(`/api/v1/v2/admin/exams/${examId}/preview`),
  v2AdminAnomalies: (examId = 'ALL') => api(`/api/v1/v2/admin/anomalies?examId=${encodeURIComponent(examId)}`),
  v2ConfirmAnomaly: (id: string, body: { action: 'send_teacher' | 'dismiss' | 'withdraw_push' | 'restore'; note?: string }) =>
    api(`/api/v1/v2/admin/anomalies/${id}/confirm`, { method: 'POST', body }),
  /* 异常通知已读：read=true 标记已读；read=false 再次点击恢复未读（按钮回到「标记已读」） */
  v2ReadAdminAnomaly: (id: string, read = true) =>
    api(`/api/v1/v2/admin/anomalies/${id}/read`, { method: 'POST', body: { read } }),
  v2ReadAllAdminAnomalies: () =>
    api('/api/v1/v2/admin/anomalies/read-all', { method: 'POST', body: {} }),
  v2TrackEvent: (body: any) => api('/api/v1/v2/telemetry/event', { method: 'POST', body }),

  v2TeacherOverview: () => api('/api/v1/v2/teacher/overview'),
  v2TeacherAnomalies: (examId = 'ALL') => api(`/api/v1/v2/teacher/anomalies?examId=${encodeURIComponent(examId)}`),
  v2TeacherMembers: () => api('/api/v1/v2/teacher/members'),
  v2ToggleFollowMember: (userId: string) => api(`/api/v1/v2/teacher/members/${userId}/follow`, { method: 'POST', body: {} }),
  v2TeacherMemberProfile: (userId: string) => api(`/api/v1/v2/teacher/members/${userId}/profile`),
  v2TeacherAiAsk: (body: { question: string; studentId?: string }) =>
    api('/api/v1/v2/teacher/ai-assistant', { method: 'POST', body }),
  /** 教师端 AI 教学助手 · DeepSeek 智能体（非流式，一次性返回 steps + report） */
  v2TeacherAiAgent: (body: { question: string; studentId?: string; sessionId?: string }) =>
    api('/api/v1/v2/teacher/ai-agent', { method: 'POST', body }),
  /** 教师端 AI 教学助手 · DeepSeek 智能体（SSE 流式步骤 + 最终报告） */
  v2TeacherAiAgentStream: (
    body: { question: string; studentId?: string; sessionId?: string },
    onEvent: (event: string, data: any) => void,
    signal?: AbortSignal
  ) => streamApi('/api/v1/v2/teacher/ai-agent/stream', body, onEvent, signal),
  /** 教师端 AI 通用问答 · 服务端代理（客户端只发问题与最近对话，服务端用本地 Key 调 DeepSeek，SSE 返回 meta/delta/final） */
  v2TeacherAiChatStream: (
    body: { question: string; history?: Array<{ role: 'user' | 'assistant'; content: string }>; sessionId?: string },
    onEvent: (event: string, data: any) => void,
    signal?: AbortSignal
  ) => streamApi('/api/v1/v2/teacher/ai-chat/stream', body, onEvent, signal),
  /** 写操作确认卡片：教师确认后执行关注学员 / 发送提醒等动作 */
  v2TeacherAiConfirmAction: (actionId: string) =>
    api(`/api/v1/v2/teacher/ai-agent/actions/${actionId}/confirm`, { method: 'POST', body: {} }),
  v2TeacherAiRejectAction: (actionId: string) =>
    api(`/api/v1/v2/teacher/ai-agent/actions/${actionId}/reject`, { method: 'POST', body: {} }),
  v2TeacherNotices: () => api('/api/v1/v2/teacher/notices'),
  /* read=true 标记已跟进；read=false 再次点击已跟进恢复为未读（按钮回到「标记已跟进」） */
  v2ReadTeacherNotice: (id: string, read = true) =>
    api(`/api/v1/v2/teacher/notices/${id}/read`, { method: 'POST', body: { read } }),
  v2ReadAllTeacherNotices: () =>
    api('/api/v1/v2/teacher/notices/read-all', { method: 'POST', body: {} }),

  /* ==================== 防作弊 · 页面切换检测 ==================== */
  /** 答卷防作弊汇总（离开次数、状态、时间线、通知与复核） */
  proctorAttempt: (attemptId: string) => api(`/api/v1/proctor/attempts/${attemptId}`),
  /** 教师/管理员：页面切换违规记录列表（作弊嫌疑置顶） */
  proctorRecords: (examId = 'ALL') => api(`/api/v1/proctor/records?examId=${encodeURIComponent(examId)}`),
  /** 教师/管理员复核：confirm_cheat 确认作弊 / dismiss 撤销误报 / withdraw 撤回结论恢复待复核（幂等） */
  proctorReview: (attemptId: string, body: { action: 'confirm_cheat' | 'dismiss' | 'withdraw'; note?: string }) =>
    api(`/api/v1/proctor/records/${attemptId}/review`, { method: 'POST', body }),
  /** 管理员端通知收件箱（页面切换作弊告警等） */
  v2AdminNotices: () => api('/api/v1/v2/admin/notices'),
  /* read=true 标记已读；read=false 再次点击已读恢复为未读 */
  v2ReadAdminNotice: (id: string, read = true) =>
    api(`/api/v1/v2/admin/notices/${id}/read`, { method: 'POST', body: { read } }),
  v2ReadAllAdminNotices: () =>
    api('/api/v1/v2/admin/notices/read-all', { method: 'POST', body: {} }),

  /* ==================== 异常作答监测（埋点识别 + 教师端提醒） ==================== */
  /** 异常作答监测规则（阈值可配置，客户端也可从答卷接口 answerMonitor.rules 获取） */
  answerMonitorRules: () => api('/api/v1/answer-monitor/rules'),
  /** 教师/管理员：异常作答明细列表（examId/attemptId/studentId/anomalyType 过滤） */
  answerMonitorRecords: (query = '') => api(`/api/v1/answer-monitor/records${query ? `?${query}` : ''}`),
  /** 单份答卷异常作答汇总与明细（教师/管理员/本人） */
  answerMonitorAttempt: (attemptId: string) => api(`/api/v1/answer-monitor/attempts/${attemptId}`)
};
