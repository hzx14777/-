'use strict';
/**
 * 教师端学情工具集（方案 A 首期）
 * - 只读工具：自动执行，直接复用 v2-mobile-domain 的聚合能力（通过 ctx 注入，不重复查库/不复制业务公式）
 * - 写工具：readonly=false，runner 只生成待确认动作卡片，教师确认后才由 confirmAction 执行
 *
 * ctx 约定（由 v2-mobile-domain.js 注入）：
 *   classData() -> buildClassData(s)
 *   studentProfile(userId) -> buildStudentProfile(s, userId) | null
 *   anomalyView(examId) -> buildAnomalyView(s, examId)
 *   anomalies() -> s.anomalies
 *   exams() -> s.boundExams
 *   followStudent(userId, followed) -> { userId, followed }
 *   remindStudent(userId, message) -> { id, studentId, studentName, teacherId, teacherName, message, status, createdAt }
 *   buildRuleFallback(question, studentId) -> 现有规则版报告
 */
const { ToolError } = require('./tool-registry');

function text(v, max = 200) {
  return String(v === null || v === undefined ? '' : v).trim().slice(0, max);
}

function briefStudent(stu) {
  return {
    studentId: stu.userId,
    realName: stu.realName,
    studentNo: stu.studentNo,
    dept: stu.dept,
    bankRate: stu.bankRate,
    bankAccuracy: stu.bankAccuracy,
    bankDone: stu.bankDone,
    avgExamScore: stu.avgExamScore,
    lastExamScore: stu.lastExamScore,
    examCount: stu.examCount,
    wrongPending: stu.wrongPending,
    wrongOverdue: stu.wrongOverdue,
    anomalyCount: stu.anomalyCount,
    followed: stu.followed,
    riskTag: stu.riskTag
  };
}

function findStudent(ctx, args, soft = false) {
  const students = ctx.classData().students || [];
  const studentId = text(args && args.studentId, 64);
  const name = text(args && args.name, 40);
  if (studentId) {
    const byId = students.find((x) => x.userId === studentId);
    if (byId) return byId;
  }
  if (name) {
    const exact = students.find((x) => x.realName === name || x.studentNo === name);
    if (exact) return exact;
    const fuzzy = students.filter((x) => x.realName.includes(name) || name.includes(x.realName));
    if (fuzzy.length === 1) return fuzzy[0];
    if (fuzzy.length > 1) {
      if (soft) return null;
      throw new ToolError(`学员“${name}”匹配到多人：${fuzzy.map((x) => x.realName).join('、')}，请改用 studentId`);
    }
  }
  if (soft) return null;
  if (!studentId && !name) throw new ToolError('请提供 studentId 或 name');
  throw new ToolError(`未找到学员${name ? `“${name}”` : ''}（studentId=${studentId || '-'}），请先调用 list_students 查询`);
}

function riskScore(stu) {
  return stu.anomalyCount * 100 + stu.wrongOverdue * 20 + Math.max(0, 100 - stu.bankRate);
}

function createTeacherTools() {
  return [
    /* ==================== 只读工具 ==================== */
    {
      name: 'get_class_overview',
      label: '全班学情概览',
      readonly: true,
      description:
        '查询班级整体学情概览：班级人数、题库平均完成率、周考参考率、周考均分、错题重写率、未读通知数、异常总数，以及各场周考与各套题库的汇总拆分。用于回答“全班本周整体学情如何”“班级整体表现”等问题。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute(_args, ctx) {
        const data = ctx.classData();
        return {
          summary: data.summary,
          exams: (data.examBreakdown || []).map((e) => ({
            examId: e.examId,
            title: e.title,
            courseName: e.courseName,
            chapterName: e.chapterName,
            participantCount: e.participantCount,
            avgScore: e.avgScore,
            passRate: e.passRate,
            maxScore: e.maxScore,
            anomalyCount: e.anomalyCount,
            answerReleased: e.answerReleased,
            endAt: e.endAt
          })),
          banks: (data.bankBreakdown || []).slice(0, 10).map((b) => ({
            bankId: b.bankId,
            title: b.title,
            chapterName: b.chapterName,
            questionCount: b.questionCount,
            activeStudents: b.activeStudents,
            totalStudents: b.totalStudents,
            completionRate: b.completionRate,
            avgAccuracy: b.avgAccuracy
          }))
        };
      },
      summarize(result) {
        const s = result.summary || {};
        return `全班 ${s.studentCount} 人 · 题库完成率 ${s.avgBankProgress}% · 周考参考率 ${s.weeklyExamRate}% · 周考均分 ${s.avgExamScore} 分 · 错题重写率 ${s.wrongRewriteRate}% · 异常 ${s.totalAnomalies} 条`;
      }
    },
    {
      name: 'list_students',
      label: '学员名单与关键指标',
      readonly: true,
      description:
        '列出班级学员及关键学情指标（题库完成率、正确率、周考均分、待重写/逾期错题、异常记录数、是否被关注、风险标签）。可用于找风险最高的学员、按成绩或刷题进度排序。',
      parameters: {
        type: 'object',
        properties: {
          sortBy: {
            type: 'string',
            enum: ['risk', 'score', 'progress', 'name'],
            description: '排序方式：risk=风险优先（默认，异常/逾期/进度落后），score=周考均分高到低，progress=题库完成率低到高，name=按姓名'
          },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回人数上限，默认 10' }
        },
        additionalProperties: false
      },
      execute(args, ctx) {
        const sortBy = args.sortBy || 'risk';
        const limit = Math.min(50, Math.max(1, Number(args.limit) || 10));
        const list = (ctx.classData().students || []).slice();
        if (sortBy === 'score') {
          list.sort((a, b) => (b.avgExamScore === null ? -1 : b.avgExamScore) - (a.avgExamScore === null ? -1 : a.avgExamScore));
        } else if (sortBy === 'progress') {
          list.sort((a, b) => a.bankRate - b.bankRate);
        } else if (sortBy === 'name') {
          list.sort((a, b) => String(a.realName).localeCompare(String(b.realName), 'zh-Hans-CN'));
        } else {
          list.sort((a, b) => riskScore(b) - riskScore(a));
        }
        return { sortBy, total: list.length, items: list.slice(0, limit).map(briefStudent) };
      },
      summarize(result) {
        return `返回 ${result.items.length}/${result.total} 名学员（排序：${result.sortBy}）`;
      }
    },
    {
      name: 'get_student_profile',
      label: '学员个人学情画像',
      readonly: true,
      description:
        '查询指定学员的完整学情画像：基础指标、各套题库练习记录、历次周考成绩与排名、异常记录、错题重写数量。可用 studentId 或姓名定位；不明确学员时先调用 list_students。',
      parameters: {
        type: 'object',
        properties: {
          studentId: { type: 'string', minLength: 1, description: '学员 userId，如 u_stu3' },
          name: { type: 'string', minLength: 1, description: '学员姓名或学号，如 王思远 / 2023013' }
        },
        additionalProperties: false
      },
      execute(args, ctx) {
        const stu = findStudent(ctx, args);
        const profile = ctx.studentProfile(stu.userId);
        if (!profile) throw new ToolError(`学员档案不存在：${stu.realName}`);
        return {
          student: briefStudent(profile.student),
          bankHistory: (profile.bankHistory || []).slice(0, 8),
          examHistory: (profile.examHistory || []).slice(0, 10),
          anomalies: (profile.anomalies || []).map((a) => ({
            examTitle: a.examTitle,
            riskLevel: a.riskLevel,
            status: a.status,
            flags: (a.flags || []).map((f) => (f && f.label) || ''),
            aiSummary: a.aiSummary || ''
          })),
          wrongCount: profile.wrongCount
        };
      },
      summarize(result) {
        const s = result.student || {};
        return `${s.realName}：题库完成率 ${s.bankRate}%（正确率 ${s.bankAccuracy}%），周考均分 ${s.avgExamScore === null ? '暂无' : `${s.avgExamScore}分`}，逾期错题 ${s.wrongOverdue} 道，异常 ${s.anomalyCount} 条`;
      }
    },
    {
      name: 'list_anomalies',
      label: '异常考试行为排查',
      readonly: true,
      description:
        '查询异常考试行为记录（全选同一选项、主观题敷衍乱写、极速交卷、高频切屏等），可按考试和风险等级过滤，返回命中明细与各考试汇总。用于“高风险异常作答”“哪些同学有异常”等问题。',
      parameters: {
        type: 'object',
        properties: {
          examId: { type: 'string', minLength: 1, description: '考试 id（如 ex_xxx）；不传或传 ALL 表示全部考试' },
          riskLevel: { type: 'string', enum: ['high', 'medium', 'low'], description: '按风险等级筛选' },
          limit: { type: 'integer', minimum: 1, maximum: 30, description: '返回明细上限，默认 10' }
        },
        additionalProperties: false
      },
      execute(args, ctx) {
        const examId = text(args.examId, 64) || 'ALL';
        const riskLevel = args.riskLevel || '';
        const limit = Math.min(30, Math.max(1, Number(args.limit) || 10));
        const view = ctx.anomalyView(examId);
        const raw = ctx.anomalies() || [];
        const filtered = raw
          .filter((a) => (examId === 'ALL' ? true : a.examId === examId))
          .filter((a) => (riskLevel ? a.riskLevel === riskLevel : true));
        const active = filtered.filter((a) => a.status !== 'dismissed');
        return {
          examId,
          examSummaries: view.exams || [],
          summary: view.summary || {},
          matched: filtered.length,
          activeCount: active.length,
          highRiskCount: active.filter((a) => a.riskLevel === 'high').length,
          items: active.slice(0, limit).map((a) => ({
            anomalyId: a.id,
            studentId: a.studentId,
            studentName: a.studentName,
            studentNo: a.studentNo,
            examId: a.examId,
            examTitle: a.examTitle,
            riskLevel: a.riskLevel,
            status: a.status,
            flags: (a.flags || []).map((f) => (f && (f.label || f.code)) || ''),
            aiSummary: a.aiSummary || '',
            metrics: a.metrics || {},
            createdAt: a.createdAt
          }))
        };
      },
      summarize(result) {
        return `命中 ${result.matched} 条异常（未忽略 ${result.activeCount} 条，高风险 ${result.highRiskCount} 条）`;
      }
    },
    {
      name: 'list_wrong_overdue',
      label: '错题逾期与刷题落后名单',
      readonly: true,
      description:
        '查询存在错题逾期未订正（wrongOverdue>0）或题库完成率低于 50% 的学员名单，用于督促跟进类问题。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute(_args, ctx) {
        const data = ctx.classData();
        const items = (data.students || [])
          .filter((x) => x.wrongOverdue > 0 || x.bankRate < 50)
          .sort((a, b) => riskScore(b) - riskScore(a))
          .map((x) => ({
            studentId: x.userId,
            realName: x.realName,
            studentNo: x.studentNo,
            bankRate: x.bankRate,
            bankDone: x.bankDone,
            wrongPending: x.wrongPending,
            wrongOverdue: x.wrongOverdue,
            lastExamScore: x.lastExamScore,
            followed: x.followed,
            riskTag: x.riskTag
          }));
        return { wrongRewriteRate: data.summary.wrongRewriteRate, total: items.length, items };
      },
      summarize(result) {
        return `需督促学员 ${result.total} 人（全班错题重写率 ${result.wrongRewriteRate}%）`;
      }
    },
    {
      name: 'get_exam_stats',
      label: '单场周考统计',
      readonly: true,
      description:
        '查询指定考试（周考）的统计：参考人数、平均分、及格率、最高分、异常数、前三名学员，以及考试起止时间与时长。考试 id 可通过 list_exams 或系统信息中的考试列表获得。',
      parameters: {
        type: 'object',
        properties: {
          examId: { type: 'string', minLength: 1, description: '考试 id，如 ex_xxx' }
        },
        required: ['examId'],
        additionalProperties: false
      },
      execute(args, ctx) {
        const data = ctx.classData();
        const e = (data.examBreakdown || []).find((x) => x.examId === args.examId);
        if (!e) {
          throw new ToolError(`未找到考试 examId=${args.examId}，可用考试：${(data.examBreakdown || []).map((x) => `${x.examId}(${x.title})`).join('、') || '无'}`);
        }
        const meta = (ctx.exams() || []).find((x) => x.id === e.examId) || {};
        const nameOf = new Map((data.students || []).map((x) => [x.userId, x]));
        return {
          examId: e.examId,
          title: e.title,
          courseName: e.courseName,
          chapterName: e.chapterName,
          startAt: meta.startAt || '',
          endAt: e.endAt || meta.endAt || '',
          duration: meta.duration || null,
          totalScore: meta.totalScore || 100,
          questionCount: Array.isArray(meta.questionIds) ? meta.questionIds.length : meta.questionCount || null,
          participantCount: e.participantCount,
          avgScore: e.avgScore,
          passRate: e.passRate,
          maxScore: e.maxScore,
          anomalyCount: e.anomalyCount,
          answerReleased: e.answerReleased,
          topStudents: (e.topStudents || []).map((r) => ({
            studentId: r.userId,
            realName: (nameOf.get(r.userId) || {}).realName || r.studentName || '',
            score: r.score,
            passed: r.passed
          }))
        };
      },
      summarize(result) {
        return `《${result.title}》：参考 ${result.participantCount} 人，均分 ${result.avgScore} 分，及格率 ${result.passRate}%，异常 ${result.anomalyCount} 条`;
      }
    },
    {
      name: 'list_exams',
      label: '周考列表',
      readonly: true,
      description: '列出当前已绑定的全部周考（考试 id、标题、课程章节、起止时间、时长、总分、题目数、答案是否已发布），用于解析教师口中的“本周周考/某场考试”。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      execute(_args, ctx) {
        const items = (ctx.exams() || []).map((ex) => ({
          examId: ex.id,
          title: ex.title,
          courseName: ex.courseName,
          chapterName: ex.chapterName,
          startAt: ex.startAt,
          endAt: ex.endAt,
          duration: ex.duration,
          totalScore: ex.totalScore,
          questionCount: Array.isArray(ex.questionIds) ? ex.questionIds.length : null,
          answerReleased: ex.answerReleased
        }));
        return { total: items.length, items };
      },
      summarize(result) {
        return `共 ${result.total} 场周考`;
      }
    },

    /* ==================== 写工具（需教师确认） ==================== */
    {
      name: 'follow_student',
      label: '关注学员',
      readonly: false,
      description:
        '关注或取消关注某位学员（写入教师的重点关注列表，便于在学情首页追踪）。这是写操作，调用后系统会生成待教师确认的卡片，教师确认后才会真正生效。',
      parameters: {
        type: 'object',
        properties: {
          studentId: { type: 'string', minLength: 1, description: '学员 userId' },
          name: { type: 'string', minLength: 1, description: '学员姓名或学号' },
          followed: { type: 'boolean', description: 'true=关注（默认），false=取消关注' }
        },
        additionalProperties: false
      },
      describeCall(args, ctx) {
        const stu = findStudent(ctx, args, true);
        const who = stu ? stu.realName : args.name || args.studentId || '该学员';
        return args.followed === false ? `取消关注学员 ${who}` : `关注学员 ${who}`;
      },
      execute(args, ctx) {
        const stu = findStudent(ctx, args);
        const followed = args.followed !== false;
        const r = ctx.followStudent(stu.userId, followed);
        return { ok: true, studentId: stu.userId, realName: stu.realName, followed: r.followed };
      },
      summarize(result) {
        return `${result.followed ? '已关注' : '已取消关注'}学员 ${result.realName}`;
      }
    },
    {
      name: 'send_student_reminder',
      label: '发送学员提醒',
      readonly: false,
      description:
        '给指定学员发送一条学习提醒（如提醒清空逾期错题、补刷题库）。这是写操作，调用后系统会生成待教师确认的卡片，教师确认后才会真正发送。',
      parameters: {
        type: 'object',
        properties: {
          studentId: { type: 'string', minLength: 1, description: '学员 userId' },
          name: { type: 'string', minLength: 1, description: '学员姓名或学号' },
          message: { type: 'string', minLength: 1, maxLength: 200, description: '提醒内容，不超过 200 字；不传则使用默认提醒文案' }
        },
        additionalProperties: false
      },
      describeCall(args, ctx) {
        const stu = findStudent(ctx, args, true);
        const who = stu ? stu.realName : args.name || args.studentId || '该学员';
        const msg = text(args.message, 80) || '请尽快完成错题订正与题库练习';
        return `向 ${who} 发送提醒：${msg}`;
      },
      execute(args, ctx) {
        const stu = findStudent(ctx, args);
        const message = text(args.message, 200) || `老师提醒你尽快完成错题订正与题库练习（当前题库完成率 ${stu.bankRate}%，逾期错题 ${stu.wrongOverdue} 道），请及时跟进。`;
        const rec = ctx.remindStudent(stu.userId, message);
        return { ok: true, reminderId: rec.id, studentId: stu.userId, realName: stu.realName, message };
      },
      summarize(result) {
        return `已向 ${result.realName} 发送提醒`;
      }
    }
  ];
}

module.exports = { createTeacherTools, briefStudent, findStudent };
