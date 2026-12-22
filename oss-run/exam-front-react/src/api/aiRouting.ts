/**
 * 教师端 AI 助手 · 问题分流（只决定调用哪条「服务端接口」，客户端不接触任何模型密钥）
 *
 * - 学情/教学数据类问题 → POST /api/v1/v2/teacher/ai-agent/stream（服务端智能体：查库、工具调用、写操作确认）
 * - 其余通用教学问答   → POST /api/v1/v2/teacher/ai-chat/stream（服务端用本地 Key 调 DeepSeek 后流式转发）
 *
 * 两条通道都由我方服务端调用大模型，API Key / baseUrl 只保存在服务器上。
 */

/** 教学数据类关键词：命中则走服务端学情智能体（需要查库/工具/写操作确认） */
const DATA_DOMAIN_RE =
  /学员|学生|同学|班级|全班|学情|周考|月考|考试|成绩|分数|均分|排名|及格|题库|刷题|错题|订正|重写|异常|作弊|切屏|诚信|答卷|试卷|答题|课程|章节|复习|练习|提醒|关注|通知|作业|表现|掌握|薄弱|预警|风险|面谈|讲评|知识点|正确率|完成率/;

/**
 * 是否需要走服务端学情/工具通道：
 * - 指定了学员、问题命中教学数据关键词、或提到具体学员姓名 → 学情智能体；
 * - 其余通用知识/教学咨询 → 服务端通用问答代理。
 */
export function needsTeacherDataChannel(question: string, studentId?: string, memberNames: string[] = []): boolean {
  if (studentId) return true;
  const q = String(question || '').trim();
  if (!q) return false;
  if (DATA_DOMAIN_RE.test(q)) return true;
  return memberNames.some((n) => typeof n === 'string' && n.trim().length >= 2 && q.includes(n.trim()));
}
