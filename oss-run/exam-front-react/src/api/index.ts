/** 接口层：路径与字段命名与 OpenAPI 文档（docs/openapi.yaml）保持一致（§10.4 接口文档为联调唯一依据） */
import { api } from './request';

export const endpoints = {
  health: () => api('/api/v1/health'),
  meta: () => api('/api/v1/meta'),
  me: () => api('/api/v1/me'),

  ssoUrl: (redirect: string, quick = false) =>
    api(`/api/v1/sso/url?redirect=${encodeURIComponent(redirect)}${quick ? '&quick=1' : ''}`),
  ssoExchange: (code: string, state: string) => api('/api/v1/sso/exchange', { method: 'POST', body: { code, state } }),
  /** 谷歌登录配置摘要（不含 secret），用于按钮状态与未配置时的指引 */
  googleConfig: () => api('/api/v1/auth/google/config'),
  /** 谷歌回调后的一次性票据换平台令牌 */
  googleExchange: (ticket: string) => api('/api/v1/auth/google/exchange', { method: 'POST', body: { ticket } }),
  logout: () => api('/api/v1/auth/logout', { method: 'POST', body: {} }),

  hall: () => api('/api/v1/hall'),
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

  /* ==================== V2.5 三端移动端核心业务接口 ==================== */
  v2MiddlewareStatus: () => api('/api/v1/v2/middleware/status'),
  v2GetProfile: () => api('/api/v1/v2/profile'),
  v2UpdateProfile: (body: { avatarUrl?: string; bio?: string }) => api('/api/v1/v2/profile', { method: 'POST', body }),
  v2ChangePassword: (body: { oldPassword: string; newPassword: string }) =>
    api('/api/v1/v2/profile/password', { method: 'POST', body }),
  v2StudentBanks: () => api('/api/v1/v2/student/banks'),
  v2BankQuestions: (bankId: string, limit = 50) => api(`/api/v1/v2/student/banks/${bankId}/questions?limit=${limit}`),
  v2PracticeSubmit: (bankId: string, body: { questionId: string; answer: any }) =>
    api(`/api/v1/v2/student/banks/${bankId}/practice`, { method: 'POST', body }),
  v2WrongRewrites: () => api('/api/v1/v2/student/wrong-rewrites'),
  v2SubmitWrongRewrite: (qid: string, answer: any) =>
    api(`/api/v1/v2/student/wrong-rewrites/${qid}/submit`, { method: 'POST', body: { answer } }),
  v2CheckWrongOverdue: () => api('/api/v1/v2/student/wrong-rewrites/check-overdue', { method: 'POST', body: {} }),
  v2Leaderboard: (query = '') => api(`/api/v1/v2/leaderboard${query ? `?${query}` : ''}`),
  v2StudentReports: () => api('/api/v1/v2/student/reports'),
  v2StudentReportDetail: (attemptId: string) => api(`/api/v1/v2/student/reports/${attemptId}`),

  v2ResetMockData: () => api('/api/v1/v2/admin/reset-mock-data', { method: 'POST', body: {} }),
  v2UploadPlanPackage: (body: any) => api('/api/v1/v2/admin/plans/upload', { method: 'POST', body }),
  v2AiGenerateBank: (body: any) => api('/api/v1/v2/admin/ai-generate-bank', { method: 'POST', body }),
  v2AiComposeExam: (body: any) => api('/api/v1/v2/admin/ai-compose-exam', { method: 'POST', body }),
  v2AdminPublishHub: () => api('/api/v1/v2/admin/publish-hub'),
  v2PublishBank: (bankId: string, published = true) =>
    api(`/api/v1/v2/admin/banks/${bankId}/publish`, { method: 'POST', body: { published } }),
  v2PreviewBank: (bankId: string, query = '') =>
    api(`/api/v1/v2/admin/banks/${bankId}/preview${query ? `?${query}` : ''}`),
  v2PreviewExam: (examId: string) => api(`/api/v1/v2/admin/exams/${examId}/preview`),
  v2AdminAnomalies: (examId = 'ALL') => api(`/api/v1/v2/admin/anomalies?examId=${encodeURIComponent(examId)}`),
  v2ConfirmAnomaly: (id: string, body: { action: 'send_teacher' | 'dismiss'; note?: string }) =>
    api(`/api/v1/v2/admin/anomalies/${id}/confirm`, { method: 'POST', body }),
  v2TrackEvent: (body: any) => api('/api/v1/v2/telemetry/event', { method: 'POST', body }),

  v2TeacherOverview: () => api('/api/v1/v2/teacher/overview'),
  v2TeacherAnomalies: (examId = 'ALL') => api(`/api/v1/v2/teacher/anomalies?examId=${encodeURIComponent(examId)}`),
  v2TeacherMembers: () => api('/api/v1/v2/teacher/members'),
  v2ToggleFollowMember: (userId: string) => api(`/api/v1/v2/teacher/members/${userId}/follow`, { method: 'POST', body: {} }),
  v2TeacherMemberProfile: (userId: string) => api(`/api/v1/v2/teacher/members/${userId}/profile`),
  v2TeacherAiAsk: (body: { question: string; studentId?: string }) =>
    api('/api/v1/v2/teacher/ai-assistant', { method: 'POST', body }),
  v2TeacherNotices: () => api('/api/v1/v2/teacher/notices'),
  v2ReadTeacherNotice: (id: string) => api(`/api/v1/v2/teacher/notices/${id}/read`, { method: 'POST', body: {} })
};
