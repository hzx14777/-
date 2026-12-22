'use strict';
/**
 * 教师端 AI 助手 · 范围守卫（仅服务教学 / 考试数据场景）
 *
 * 背景：教师端 AI 助手只允许输出对教师有用的教学内容（学情分析、周考成绩、
 * 题库错题、异常作答、学员关注与提醒等）。天气、算术（1+1）、闲聊、生活服务
 * 等与教学无关的请求一律拒绝，且不调用大模型、不暴露任何通用问答能力。
 *
 * 两层防护：
 *   1) 本模块的确定性守卫：对「明显范围外」的请求（纯算式、天气、明显闲聊）在
 *      调用模型前直接拦截，返回统一的 out_of_scope 报告；命中教学域关键词时放行。
 *   2) agent-runner 系统提示词：要求模型对语义上仍属范围外的请求输出
 *      mode=out_of_scope，并由 normalizeReport 强制归一为下方固定拒答文案。
 */

const OFF_SCOPE_MODE = 'out_of_scope';
const OFF_SCOPE_TITLE = '仅支持教学相关事务';
const OFF_SCOPE_SUMMARY =
  '我是教师端教学与考试数据助手，仅支持学情分析、周考成绩、题库错题、异常作答、学员关注与提醒等教学相关事务，不回答天气、算术等其他问题。请描述您要分析的教学问题，或直接点选学员。';

/** 教学 / 考试数据域关键词：命中任一即交由模型按教学问题处理 */
const DOMAIN_RE =
  /学员|学生|同学|班级|全班|学情|周考|月考|考试|成绩|分数|均分|排名|及格|题库|刷题|错题|订正|重写|异常|作弊|切屏|诚信|答卷|试卷|题目|答题|课程|章节|教学|复习|练习|提醒|关注|通知|作业|表现|掌握|薄弱|预警|风险|面谈|讲评|知识点|正确率|完成率/;

/** 明显范围外：天气类 */
const WEATHER_RE =
  /天气|气温|温度|下雨|下雪|刮风|台风|雾霾|空气质量|紫外线|天气预报|冷空气|穿什么衣服|带伞/;

/** 明显范围外：闲聊 / 生活服务 / 通用写作翻译等 */
const CHITCHAT_RE =
  /讲个?笑话|说个?笑话|写.{0,4}(诗|故事|作文|小说|代码|程序|祝福语)|唱.{0,2}歌|翻译|星座|运势|彩票|股票|基金|电影|电视剧|综艺|游戏攻略|菜谱|做菜|美食|旅游攻略|逛街|购物|减肥|相亲|恋爱|写情书/i;

/** 明显范围外：问候 / 身份类短句（统一返回固定范围说明） */
const GREETING_RE =
  /^(你好|您好|嗨|哈喽|hi|hello|hey|在吗|有人吗|你是谁|你叫什么|你能做什么|你会什么|你可以做什么|谢谢|感谢|多谢)[\s!！。,.，?？~～]*$/i;

/** 纯算式 / 算术题：1+1、2*3等于几、(1+2)*3是多少、计算 100/4 等 */
function isPureMathQuestion(q) {
  const cleaned = String(q || '')
    .replace(/\s+/g, '')
    .replace(/^(请问|请帮我|帮我|请|麻烦|我想问一下|我想问|能帮我|可以帮我|计算|算一下|算算)+/, '')
    .replace(/[?？。！!，,~～]+$/g, '');
  if (!/^[\d０-９+\-*/×÷^().=＝]+(等于几|等于多少|等于什么|等于|是多少|是几|几|多少)?$/.test(cleaned)) return false;
  return /[+\-*/×÷^]/.test(cleaned);
}

function isTeacherDomainQuestion(question) {
  const q = String(question || '').trim();
  if (!q) return false;
  return DOMAIN_RE.test(q) || /^\d{4,}$/.test(q);
}

/**
 * 范围判定
 * @param {string} question
 * @returns {{ offTopic: boolean, reason: '' | 'math' | 'weather' | 'chitchat' }}
 */
function checkScope(question) {
  const q = String(question || '').trim();
  if (!q) return { offTopic: false, reason: '' };
  /* 命中教学域关键词：即使夹带“天气/温度/计算”等词也交给模型按教学语义处理 */
  if (DOMAIN_RE.test(q)) return { offTopic: false, reason: '' };
  if (isPureMathQuestion(q)) return { offTopic: true, reason: 'math' };
  if (WEATHER_RE.test(q)) return { offTopic: true, reason: 'weather' };
  if (GREETING_RE.test(q)) return { offTopic: true, reason: 'chitchat' };
  if (CHITCHAT_RE.test(q)) return { offTopic: true, reason: 'chitchat' };
  return { offTopic: false, reason: '' };
}

/** 统一的“范围外”拒答报告（字段与正常报告完全兼容） */
function buildOffScopeReport() {
  return {
    mode: OFF_SCOPE_MODE,
    title: OFF_SCOPE_TITLE,
    summary: OFF_SCOPE_SUMMARY,
    metrics: [],
    highlights: [],
    advice: ''
  };
}

module.exports = {
  OFF_SCOPE_MODE,
  OFF_SCOPE_TITLE,
  OFF_SCOPE_SUMMARY,
  DOMAIN_RE,
  checkScope,
  isPureMathQuestion,
  isTeacherDomainQuestion,
  buildOffScopeReport
};
