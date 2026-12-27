/**
 * 移动端答题页（学员正式作答）
 *
 * 与 PC 版 `pages/Answer.tsx` 使用同一套接口与规则：
 * - 取卷 `GET /attempts/:id`、自动保存 `PATCH /attempts/:id/answers`、
 *   交卷 `POST /attempts/:id/submit`、行为事件 `POST /attempts/:id/events`，一个字段都不新增；
 * - 答案结构与 PC 完全一致（单选/判断=选项 id 字符串、多选=id 数组、填空=按空数组、简答=字符串），
 *   因此两端交替作答、交卷判分结果必然一致；
 * - 计时以服务端 `deadlineAt` 为唯一权威：本地每秒刷新一次剩余秒数，回到前台时自动校正，
 *   避免手机切后台被系统节流导致倒计时变慢；「时间到」后仍保留交卷入口（与 PC 同规则）。
 *
 * 版式差异只在「窄屏 + 触控」：顶栏计时与交卷、单题滚动、底部题目切换、答题卡抽屉。
 * 老师/管理员的判定与权限完全沿用服务端下发的字段，本页不做任何本地规则重算。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Button, Drawer, Input } from 'antd';
import {
  BookOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  EditOutlined,
  FlagFilled,
  FlagOutlined,
  LeftOutlined,
  RightOutlined,
  UnorderedListOutlined
} from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { optionsOf } from '../../utils/paper';
import { dict } from '../../constants/dictionary';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import { ProctorNotice } from '../../components';
import { createProctorMonitor, type ProctorMonitor, type ProctorSummary } from '../../utils/proctor';
import { createAnswerMonitor, type AnswerMonitor } from '../../utils/answerMonitor';
import { getExamGuardStatus, onExamGuard, startExamGuard, stopExamGuard } from '../../native/bridge';

const CN_NUM = ['一', '二', '三', '四', '五'];

/** 与 PC 同一套「已作答」判定，避免两端统计口径不一致 */
const isDone = (v: any) => v !== '' && v != null && !(Array.isArray(v) && !v.length);

export default function MobileAnswer() {
  const { attemptId } = useParams();
  const nav = useNavigate();
  const { message, modal } = AntApp.useApp();

  const [a, setA] = useState<any>(null);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [cur, setCur] = useState(0);
  const [remain, setRemain] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [flags, setFlags] = useState<Set<number>>(new Set());
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [savedAt, setSavedAt] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftOpen, setDraftOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [timeUp, setTimeUp] = useState(false);

  const eventsBuf = useRef<any[]>([]);
  const answersRef = useRef(answers);
  answersRef.current = answers;
  /* 防作弊当前状态（服务端权威）：与 PC 共用同一套监测逻辑与提示口径 */
  const [proctor, setProctor] = useState<ProctorSummary | null>(null);
  const monitorRef = useRef<ProctorMonitor | null>(null);
  /* 异常作答监测（埋点采集）：与服务端 answer-monitor.js 同一套规则口径 */
  const answerMonitorRef = useRef<AnswerMonitor | null>(null);
  const answerRulesRef = useRef<any>(null);
  const warningOpenRef = useRef(false);
  const cheatShownRef = useRef(false);
  const autoModalShownRef = useRef(false);
  /** 到点自动交卷只触发一次 */
  const deadlineAutoRef = useRef(false);
  /* 防小窗守护状态与弹窗去重（首次警告单独确认，不与切屏警告混用） */
  const overlayWarnOpenRef = useRef(false);
  const smallWindowBlurRef = useRef(false);
  const multiWindowRef = useRef(false);
  /** 服务端下发的绝对截止时刻（毫秒），存在时优先用它算剩余时间 */
  const deadlineRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  /* ---- 加载答卷 ---- */
  const [attemptError, setAttemptError] = useState(false);
  const [attemptReload, setAttemptReload] = useState(0);

  useEffect(() => {
    if (!attemptId) return;
    let alive = true;
    setAttemptError(false);
    endpoints
      .attempt(attemptId)
      .then((r: any) => {
        if (!alive) return;
        setA(r);
        setAnswers(r.answers || {});
        setRemain(r.remainSeconds || 0);
        setTimeUp(r.status === 'answering' && (r.remainSeconds || 0) <= 0);
        deadlineRef.current = r.deadlineAt ? new Date(r.deadlineAt).getTime() : null;
        if (r.proctor) setProctor(r.proctor);
        answerRulesRef.current = r.answerMonitor?.rules || null;
      })
      .catch(() => {
        if (alive) setAttemptError(true);
      });
    return () => {
      alive = false;
    };
  }, [attemptId, attemptReload]);

  /* ---- 草稿纸：与 PC 共用同一个 localStorage 键 ---- */
  useEffect(() => {
    if (!attemptId) return;
    try {
      const raw = localStorage.getItem(`yj_draft_${attemptId}`);
      setDrafts(raw ? JSON.parse(raw) : {});
    } catch {
      setDrafts({});
    }
  }, [attemptId]);

  /* ---- 计时：以服务端 deadline 为准，回前台立即校正 ---- */
  useEffect(() => {
    if (!a || a.status !== 'answering') return;
    const tick = () => {
      const d = deadlineRef.current;
      if (d) {
        const left = Math.max(0, Math.round((d - Date.now()) / 1000));
        setRemain(left);
        if (left === 0) setTimeUp(true);
      } else {
        /* 服务端未带 deadlineAt 时退回本地递减，行为与 PC 一致 */
        setRemain((x) => Math.max(0, x - 1));
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    /* 手机切后台/锁屏后定时器会被节流，回到前台必须重新对齐服务端时间 */
    const onVis = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [a?.id, a?.status]);

  /* ---- 自动保存（20s，与 PC 相同频率） ---- */
  const save = useCallback(async () => {
    if (!attemptId || !a || a.status !== 'answering' || timeUp) return;
    setSaveState('saving');
    try {
      await endpoints.saveAnswers(attemptId, answersRef.current);
      setSaveState('saved');
      setSavedAt(new Date().toTimeString().slice(0, 5));
    } catch (err: any) {
      /* 服务端判定已过截止时间并自动交卷：锁定作答并刷新为已提交视图 */
      if (err?.code === 'DEADLINE_EXCEEDED' || err?.code === 'CONFLICT') {
        setTimeUp(true);
        setRemain(0);
        endpoints.attempt(attemptId).then((r: any) => setA(r)).catch(() => {});
      }
      /* 其他失败由下个周期静默重试，不打断作答 */
      setSaveState('idle');
    }
  }, [attemptId, a?.id, a?.status, timeUp]);

  /* ---- 到点自动交卷：只提交一次，交卷后切换为已提交视图 ---- */
  useEffect(() => {
    if (!timeUp || !a || a.status !== 'answering' || deadlineAutoRef.current || !attemptId) return;
    deadlineAutoRef.current = true;
    message.warning('考试时间已到，系统正在自动交卷…');
    endpoints.submitAttempt(attemptId, answersRef.current)
      .catch(() => { /* 服务端到期巡检同样会自动交卷，失败不阻断刷新 */ })
      .finally(() => {
        endpoints.attempt(attemptId).then((r: any) => setA(r)).catch(() => {});
      });
  }, [timeUp, a?.id, a?.status, attemptId, message]);

  useEffect(() => {
    if (!a || a.status !== 'answering') return;
    const t = setInterval(save, 20000);
    return () => clearInterval(t);
  }, [a?.id, a?.status, save]);

  /* ---- 行为留痕：监听项与 PC 完全一致（仅留痕，不阻断作答） ---- */
  const track = useCallback((type: string, detail?: string) => {
    eventsBuf.current.push({ type, detail: detail || '' });
  }, []);

  useEffect(() => {
    if (!attemptId || !a || a.status !== 'answering') return;
    const flush = () => {
      if (!eventsBuf.current.length) return;
      const list = eventsBuf.current.splice(0);
      endpoints.pushEvents(attemptId, list).catch(() => {});
    };
    const onVis = () => {
      if (document.hidden) {
        /* 手机端离开页面风险更高：先落一次答案；切屏事件由下方切屏监测模块统一即时上报 */
        save();
        flush();
      }
    };
    const onFs = () => {
      if (!document.fullscreenElement) track('fullscreen_exit', '退出全屏');
    };
    const onCopy = () => track('copy', '复制操作');
    const onPaste = () => track('paste', '粘贴操作');
    const onCtx = (e: Event) => {
      e.preventDefault();
      track('contextmenu', '右键菜单');
    };
    document.addEventListener('visibilitychange', onVis);
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('copy', onCopy);
    document.addEventListener('paste', onPaste);
    document.addEventListener('contextmenu', onCtx);
    const t = setInterval(flush, 8000);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('paste', onPaste);
      document.removeEventListener('contextmenu', onCtx);
      clearInterval(t);
      flush();
    };
  }, [attemptId, a?.id, a?.status, track, save]);

  /* ---- 防作弊：切屏监测（与 PC 共用 utils/proctor，移动端切后台记 mobile_background） ---- */
  useEffect(() => {
    if (!attemptId || !a || a.status !== 'answering') return;
    const mon = createProctorMonitor({
      attemptId,
      source: 'mobile_web',
      onState: (s) => setProctor(s),
      onSuperseded: () => message.warning('当前答卷已在其他窗口打开，本窗口不再记录切屏行为'),
      /* 离开类事件附带最新答案快照：第二次离开触发自动交卷时保留最新作答 */
      getAnswers: () => answersRef.current
    });
    monitorRef.current = mon;
    mon.start();
    return () => {
      mon.stop();
      monitorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptId, a?.id, a?.status]);

  /* ---- 防作弊：防小窗守护（Android 原生检测悬浮小窗/小窗/分屏；首次警告、第二次自动交卷） ---- */
  useEffect(() => {
    if (!attemptId || !a || a.status !== 'answering') return;
    let alive = true;
    smallWindowBlurRef.current = false;
    multiWindowRef.current = false;

    const reportOverlay = (detail: string) => {
      monitorRef.current?.reportSmallWindow(detail);
    };

    const off = onExamGuard((ev) => {
      if (!alive) return;
      if (ev.type === 'guard_state') return;
      if (ev.type === 'overlay') {
        /* 无障碍精确检测：每一轮小窗（出现 → 关闭）只上报一次，closed 表示是否已自动关闭 */
        reportOverlay(
          `source=${ev.source || 'accessibility'}${ev.packageName ? ` pkg=${ev.packageName}` : ''} closed=${ev.closed ? '1' : '0'}`
        );
        return;
      }
      if (ev.type === 'window_blur') {
        /* 未开启无障碍时的失焦兜底：一次失焦只记一轮，焦点回来后重新布防 */
        if (smallWindowBlurRef.current) return;
        smallWindowBlurRef.current = true;
        reportOverlay('source=window_focus');
        return;
      }
      if (ev.type === 'window_focus') {
        smallWindowBlurRef.current = false;
        return;
      }
      if (ev.type === 'multi_window') {
        if (multiWindowRef.current) return;
        multiWindowRef.current = true;
        reportOverlay(`source=${ev.source || 'app_multi_window'}${ev.detail ? ` detail=${ev.detail}` : ''}`);
        return;
      }
      if (ev.type === 'multi_window_end') {
        multiWindowRef.current = false;
      }
    });

    startExamGuard()
      .then((st) => {
        if (!alive || !st) return;
        /* 进入答题页时本应用已处于分屏/小窗/画中画：立即按一次小窗违规上报 */
        getExamGuardStatus()
          .then((cur) => {
            if (!alive) return;
            if (cur.supported && cur.appMultiWindow && !multiWindowRef.current) {
              multiWindowRef.current = true;
              reportOverlay('source=app_multi_window detail=already_in_multi_window');
            }
          })
          .catch(() => undefined);
      })
      .catch(() => undefined);

    return () => {
      alive = false;
      off();
      smallWindowBlurRef.current = false;
      multiWindowRef.current = false;
      void stopExamGuard();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptId, a?.id, a?.status]);

  /* ---- 异常作答监测：记录作答变化，识别连续同选/长时间同选/无意义重复/答非所问并批量上报 ---- */
  useEffect(() => {
    if (!attemptId || !a || a.status !== 'answering') return;
    const mon = createAnswerMonitor({
      attemptId,
      source: 'mobile_web',
      questions: a.questions || [],
      rules: answerRulesRef.current,
      getAnswers: () => answersRef.current
    });
    answerMonitorRef.current = mon;
    mon.start();
    mon.notifyQuestionFocus(a.questions?.[cur]?.qid || null);
    return () => {
      mon.stop();
      answerMonitorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attemptId, a?.id, a?.status]);

  /* 切题时重置「同题长时间保持同一选项」计时 */
  useEffect(() => {
    answerMonitorRef.current?.notifyQuestionFocus(a?.questions?.[cur]?.qid || null);
  }, [cur, a?.questions]);

  /* ---- 防作弊提示：首次警告 / 第二次已记录（不暂停计时、不阻断作答） ---- */
  useEffect(() => {
    if (!proctor) return;
    if (proctor.warningAckRequired && !warningOpenRef.current) {
      warningOpenRef.current = true;
      modal.warning({
        title: '警告：请勿离开考试页面',
        width: 360,
        centered: true,
        closable: false,
        maskClosable: false,
        keyboard: false,
        okText: '我知道了，继续作答',
        okButtonProps: { size: 'large' },
        content: <ProctorNotice kind="warning" count={proctor.effectiveLeaveCount} mobile />,
        onOk: () => {
          warningOpenRef.current = false;
          setProctor((p) => (p ? { ...p, warningAckRequired: false, warningAckAt: p.warningAckAt || new Date().toISOString() } : p));
          monitorRef.current?.ackWarning();
        }
      });
    } else if (proctor.status !== 'warned' && !proctor.warningAckRequired) {
      warningOpenRef.current = false;
    }
  }, [proctor, modal]);

  /* ---- 防作弊提示：首次检测到小窗/悬浮窗仅警告（独立于切屏计数）；第二次由服务端自动交卷 ---- */
  useEffect(() => {
    if (!proctor) return;
    if (proctor.autoSubmitted) {
      /* 自动交卷弹窗优先，不再叠加小窗首次警告 */
      overlayWarnOpenRef.current = false;
      return;
    }
    if (proctor.overlayWarningRequired && !overlayWarnOpenRef.current) {
      overlayWarnOpenRef.current = true;
      modal.warning({
        title: '警告：检测到开启小窗',
        width: 360,
        centered: true,
        closable: false,
        maskClosable: false,
        keyboard: false,
        okText: '我已关闭小窗，继续作答',
        okButtonProps: { size: 'large' },
        content: (
          <ProctorNotice kind="warning" count={proctor.overlayCount || 1} reason="floating_window" mobile />
        ),
        onOk: () => {
          overlayWarnOpenRef.current = false;
          setProctor((p) =>
            p
              ? {
                  ...p,
                  overlayWarningRequired: false,
                  overlayWarningAckAt: p.overlayWarningAckAt || new Date().toISOString()
                }
              : p
          );
          monitorRef.current?.ackSmallWindowWarning();
        }
      });
    } else if (!proctor.overlayWarningRequired) {
      overlayWarnOpenRef.current = false;
    }
  }, [proctor, modal]);

  /* ---- 防作弊提示：首次警告；第二次离开或再次开启小窗，由服务端立即自动交卷并锁定作答 ---- */
  useEffect(() => {
    if (!proctor) return;
    const bySmallWindow = proctor.cheatTriggerMethod === 'floating_window';
    if (proctor.autoSubmitted) {
      if (autoModalShownRef.current) return;
      autoModalShownRef.current = true;
      /* 停止本地监测与心跳，切换为已提交视图（服务端答卷状态已锁定，后续保存/提交均不会改写答案） */
      monitorRef.current?.stop();
      answerMonitorRef.current?.stop();
      setA((prev: any) =>
        prev && prev.status === 'answering'
          ? { ...prev, status: proctor.submission?.attemptStatus || 'submitted', submitCause: 'proctor_cheat_auto' }
          : prev
      );
      modal.warning({
        title: bySmallWindow ? '已自动交卷：再次检测到开启小窗' : '已自动交卷：累计离开考试页面达 3 次',
        width: 360,
        centered: true,
        closable: false,
        maskClosable: false,
        keyboard: false,
        okText: '查看成绩单',
        okButtonProps: { size: 'large', danger: true },
        content: (
          <ProctorNotice
            kind="auto_submitted"
            count={bySmallWindow ? proctor.overlayCount || 2 : proctor.effectiveLeaveCount}
            reason={bySmallWindow ? 'floating_window' : 'leave'}
            mobile
          />
        ),
        onOk: () => {
          nav(`/result/${attemptId}`);
        }
      });
      return;
    }
    if (proctor.status === 'cheat_suspect' && !cheatShownRef.current) {
      cheatShownRef.current = true;
      modal.warning({
        title: bySmallWindow ? '已记录：再次检测到开启小窗' : '已记录：累计离开考试页面达 3 次',
        width: 360,
        centered: true,
        closable: false,
        maskClosable: false,
        keyboard: false,
        okText: '我知道了，继续作答',
        okButtonProps: { size: 'large' },
        content: (
          <ProctorNotice
            kind="recorded"
            count={bySmallWindow ? proctor.overlayCount || 2 : proctor.effectiveLeaveCount}
            reason={bySmallWindow ? 'floating_window' : 'leave'}
            mobile
          />
        )
      });
    }
  }, [proctor, modal, nav, attemptId]);

  const setAnswer = (qid: string, val: any) => {
    /* 已自动交卷或考试时间已到：锁定作答，后续输入一律忽略 */
    if (autoModalShownRef.current || timeUp || remain <= 0) return;
    setAnswers((prev) => ({ ...prev, [qid]: val }));
    answerMonitorRef.current?.notifyAnswerChange(qid, val);
  };

  const writeDraft = (qid: string, v: string) => {
    const next = { ...drafts };
    if (v.trim()) next[qid] = v;
    else delete next[qid];
    setDrafts(next);
    try {
      localStorage.setItem(`yj_draft_${attemptId}`, JSON.stringify(next));
    } catch {
      /* 隐私模式或配额满时忽略，不阻断作答 */
    }
  };

  const answeredCount = useMemo(
    () => (a ? a.questions.filter((x: any) => isDone(answers[x.qid])).length : 0),
    [a, answers]
  );

  const doSubmit = useCallback(() => {
    /* 已因第二次离开被自动交卷：直接进入成绩单，不再重复提交 */
    if (autoModalShownRef.current) {
      nav(`/result/${attemptId}`);
      return;
    }
    const total = a?.questions?.length || 0;
    const blank = total - answeredCount;
    modal.confirm({
      title: '确认交卷？',
      content: `已答 ${answeredCount} / ${total} 题${blank > 0 ? `，还有 ${blank} 题未作答` : ''}。交卷后客观题立即判分，简答题进入阅卷队列，且不可再修改。`,
      okText: '确认交卷',
      cancelText: '继续作答',
      /* 手机端：确认框居中、按钮放大到易点尺寸（走 antd 属性，不覆盖 .ant-* 内部样式） */
      centered: true,
      okButtonProps: { size: 'large' },
      cancelButtonProps: { size: 'large' },
      onOk: async () => {
        setSubmitting(true);
        try {
          /* 交卷前立即评估并上报剩余异常作答事件（失败不阻断交卷，服务端交卷兜底扫描会补齐） */
          await answerMonitorRef.current?.flushBeforeSubmit().catch(() => {});
          await save();
          const r = await endpoints.submitAttempt(attemptId!, answersRef.current);
          message.success(r.message || '已交卷');
          nav(`/result/${r.attemptId}`);
        } finally {
          setSubmitting(false);
        }
      }
    });
  }, [a?.questions?.length, answeredCount, attemptId, message, modal, nav, save]);

  const mm = useMemo(() => {
    const h = Math.floor(remain / 3600);
    const m = Math.floor((remain % 3600) / 60);
    const s = remain % 60;
    const two = (n: number) => String(n).padStart(2, '0');
    return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
  }, [remain]);

  /* 题型分组：与 PC 左侧导航同一套顺序，用于答题卡分区 */
  const navGroups = useMemo(() => {
    if (!a) return [];
    const map = new Map<string, { i: number; q: any }[]>();
    a.questions.forEach((q: any, i: number) => {
      const arr = map.get(q.type) || [];
      arr.push({ i, q });
      map.set(q.type, arr);
    });
    return ['single', 'multiple', 'judge', 'blank', 'essay']
      .filter((t) => map.has(t))
      .map((t) => ({
        type: t,
        label: dict('questionType', t).label,
        items: map.get(t)!
      }));
  }, [a]);

  /* 切题后回到题首，避免带着上一题的滚动位置看新题 */
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [cur]);

  if (!a) {
    if (attemptError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="答卷加载失败"
            description="作答进度保存在服务端，重试即可继续考试"
            onRetry={() => setAttemptReload((k) => k + 1)}
            retryText="重新加载"
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载答卷…" minHeight={320} />;
  }

  if (a.status !== 'answering') {
    const deadlineAuto = a.submitCause === 'deadline_auto';
    const auto = deadlineAuto || a.submitCause === 'proctor_cheat_auto' || !!proctor?.autoSubmitted;
    const autoBySmallWindow = auto && proctor?.cheatTriggerMethod === 'floating_window';
    return (
      <div className="m-exam-done">
        <CheckCircleFilled style={{ fontSize: 42, color: auto ? '#D4380D' : 'var(--yj-ok)' }} />
        <h2>{auto ? '已自动交卷' : '该答卷已提交'}</h2>
        <p>
          {auto
            ? deadlineAuto
              ? '考试时间已到，系统已自动提交您的答卷并锁定作答，截止前已保存的作答已参与判分。'
              : autoBySmallWindow
                ? '因再次检测到开启小窗/悬浮窗，系统已立即提交您的答卷并锁定作答，已答内容已保留并参与判分，成绩待教师复核。'
                : '因累计离开考试页面达 3 次，系统已立即提交您的答卷并锁定作答，已答内容已保留并参与判分，成绩待教师复核。'
            : '客观题已判分，简答题确认后可查看完整成绩。'}
        </p>
        <Button type="primary" size="large" block onClick={() => nav(`/result/${a.id}`)}>
          查看成绩单
        </Button>
      </div>
    );
  }

  const total = a.questions.length;
  const q = a.questions[cur];
  const ans = answers[q.qid];
  const flagged = flags.has(cur);
  const groupName = a.groups.find((g: any) => g.id === q.group)?.name;
  const progress = total ? Math.round((answeredCount / total) * 100) : 0;
  const urgent = remain <= 300;
  const locked = timeUp || remain <= 0;
  const canBack = a.allowBacktrack && cur > 0;

  const toggleFlag = () =>
    setFlags((prev) => {
      const next = new Set(prev);
      if (next.has(cur)) next.delete(cur);
      else next.add(cur);
      return next;
    });

  const go = (i: number) => {
    if (i < 0 || i >= total) return;
    if (i < cur && !a.allowBacktrack) return;
    setCur(i);
  };

  const renderAnswer = () => {
    if (q.type === 'single' || q.type === 'judge') {
      const opts = optionsOf(q);
      return (
        <div className="m-opts" role="radiogroup" aria-label="选项">
          {opts.map((o: any) => {
            const on = ans === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={locked}
                className={`m-opt${on ? ' on' : ''}`}
                onClick={() => setAnswer(q.qid, o.id)}
              >
                {q.type !== 'judge' && <span className="m-opt-k">{o.id}</span>}
                <span className="m-opt-t">{o.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (q.type === 'multiple') {
      const arr: string[] = Array.isArray(ans) ? ans : [];
      return (
        <div className="m-opts" role="group" aria-label="多选项">
          {optionsOf(q).map((o: any) => {
            const on = arr.includes(o.id);
            return (
              <button
                key={o.id}
                type="button"
                aria-pressed={on}
                disabled={locked}
                className={`m-opt m-opt-multi${on ? ' on' : ''}`}
                onClick={() => setAnswer(q.qid, on ? arr.filter((x) => x !== o.id) : [...arr, o.id])}
              >
                <span className="m-opt-k">{o.id}</span>
                <span className="m-opt-t">{o.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (q.type === 'blank') {
      const n = q.blankCount || 1;
      return (
        <div className="m-blanks">
          {Array.from({ length: n }).map((_, i) => (
            <label key={i} className="m-blank">
              <span>第 {i + 1} 空</span>
              <Input
                size="large"
                disabled={locked}
                placeholder="填写答案"
                style={{ fontSize: 16 }}
                autoComplete="off"
                value={(Array.isArray(ans) ? ans[i] : ans) || ''}
                onChange={(e) => {
                  const next = Array.isArray(ans) ? [...ans] : new Array(n).fill('');
                  next[i] = e.target.value;
                  setAnswer(q.qid, next);
                }}
              />
            </label>
          ))}
        </div>
      );
    }

    return (
      <div>
        <Input.TextArea
          rows={6}
          disabled={locked}
          style={{ fontSize: 16, lineHeight: 1.7 }}
          value={ans || ''}
          onChange={(e) => setAnswer(q.qid, e.target.value)}
        />
        <div className="m-essay-count">{(ans || '').length} 字</div>
      </div>
    );
  };

  return (
    <div className="m-exam">
      {/* ---------------- 考试顶栏：标题 / 计时 / 交卷 ---------------- */}
      <header className="m-exam-bar">
        <div className="m-exam-bar-row">
          <div className="m-exam-name">
            <b>{a.examTitle}</b>
            <span>
              {a.userName || '考生'} · {total} 题 · {a.allowBacktrack ? '可回查' : '禁止回查'}
            </span>
          </div>
          <div className={`m-exam-timer${urgent ? ' urgent' : ''}`} aria-live="off">
            <ClockCircleOutlined />
            <span className="num">{mm}</span>
          </div>
          <button type="button" className="m-exam-submit" disabled={submitting} onClick={doSubmit}>
            交卷
          </button>
        </div>
        <div className="m-exam-bar-row2">
          <span className="m-exam-count">
            已答 <b>{answeredCount}</b>/{total}
          </span>
          <div className="m-exam-prog">
            <i style={{ width: `${progress}%` }} />
          </div>
          <span className="m-exam-pct">{progress}%</span>
          {proctor && proctor.effectiveLeaveCount > 0 && (
            <span className={`m-badge ${proctor.status === 'cheat_suspect' ? 'bad' : 'gold'}`} style={{ marginLeft: 6 }}>
              {proctor.status === 'cheat_suspect'
                ? `作弊嫌疑待复核 · ${proctor.effectiveLeaveCount} 次`
                : `已警告 · ${proctor.effectiveLeaveCount} 次`}
            </span>
          )}
        </div>
        {locked && (
          <div className="m-exam-alert">考试时间已到，系统已自动交卷并锁定作答，无法继续答题。</div>
        )}
      </header>

      {/* ---------------- 单题 ---------------- */}
      <main className="m-exam-body" ref={bodyRef}>
        <div className="m-qcard">
          <div className="m-qhead">
            <span className="m-qno num">{String(cur + 1).padStart(2, '0')}</span>
            <span className="m-qof">/ {total}</span>
            <span className="m-badge pri">{dict('questionType', q.type).label}</span>
            <span className="m-badge gold">{q.score} 分</span>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`m-q-tool${drafts[q.qid] ? ' on' : ''}`}
                aria-label="草稿纸"
                onClick={() => setDraftOpen(true)}
              >
                <EditOutlined />
                草稿
              </button>
              <button
                type="button"
                className={`m-q-tool${flagged ? ' warn' : ''}`}
                aria-label={flagged ? '取消标记' : '标记待查'}
                onClick={toggleFlag}
              >
                {flagged ? <FlagFilled /> : <FlagOutlined />}
                {flagged ? '已标记' : '标记'}
              </button>
            </span>
          </div>

          {groupName && <div className="m-qgroup">{groupName}</div>}
          <div className="m-qstem">{q.stem}</div>
          {renderAnswer()}
        </div>

        <div className="m-qfoot-tip">
          {a.allowBacktrack ? '本场允许回查修改，答案每 20 秒自动保存。' : '本场禁止回查，提交前请确认当前题。'}
          {' '}切屏首次警告，累计离开达 3 次将立即自动交卷并锁定作答；开启小窗/悬浮窗首次警告，再次开启将立即自动交卷。
          {saveState === 'saved' && ` 已保存 ${savedAt}`}
          {saveState === 'saving' && ' 正在保存…'}
        </div>

        {a.events?.length > 0 && (
          <div className="m-proctor">
            行为留痕：{a.events.slice(-3).map((e: any) => `${e.type}${e.detail ? `(${e.detail})` : ''}`).join('；')}
          </div>
        )}
      </main>

      {/* ---------------- 底部：切题与答题卡 ---------------- */}
      <footer className="m-exam-foot">
        <button type="button" className="m-exam-nav" disabled={!canBack} onClick={() => go(cur - 1)}>
          <LeftOutlined />
          上一题
        </button>
        <button type="button" className="m-exam-sheet-btn" onClick={() => setSheetOpen(true)}>
          <UnorderedListOutlined />
          答题卡
          <b>
            {answeredCount}/{total}
          </b>
        </button>
        <button
          type="button"
          className="m-exam-nav primary"
          disabled={submitting}
          onClick={() => (cur >= total - 1 ? doSubmit() : go(cur + 1))}
        >
          {cur >= total - 1 ? '提交' : '下一题'}
          {cur < total - 1 && <RightOutlined />}
        </button>
      </footer>

      {/* ---------------- 答题卡抽屉 ---------------- */}
      <Drawer
        title={`答题卡 ${answeredCount}/${total}`}
        placement="bottom"
        height="76%"
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        styles={{ body: { display: 'flex', flexDirection: 'column', paddingBottom: 12 } }}
      >
        <div className="m-sheet-sum">
          <div>
            <b>{answeredCount}</b>
            <span>已答</span>
          </div>
          <div>
            <b>{total - answeredCount}</b>
            <span>未答</span>
          </div>
          <div>
            <b>{flags.size}</b>
            <span>标记</span>
          </div>
          <div>
            <b>{progress}%</b>
            <span>完成度</span>
          </div>
        </div>

        <div className="m-sheet-scroll">
          {navGroups.map((g, gi) => (
            <div key={g.type} className="m-sheet-group">
              <div className="m-sheet-group-title">
                {CN_NUM[gi]}、{g.label}
              </div>
              <div className="m-sheet-grid">
                {g.items.map(({ i, q: item }) => {
                  const done = isDone(answers[item.qid]);
                  return (
                    <button
                      key={item.qid}
                      type="button"
                      className={`m-sheet-cell${done ? ' done' : ''}${i === cur ? ' on' : ''}`}
                      onClick={() => {
                        setCur(i);
                        setSheetOpen(false);
                      }}
                    >
                      {i + 1}
                      {flags.has(i) && <i className="flag" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="m-sheet-legend">
            <span>
              <i style={{ background: '#1657D6' }} />
              当前
            </span>
            <span>
              <i style={{ background: '#C9DBFA' }} />
              已答
            </span>
            <span>
              <i style={{ background: '#E7ECF5' }} />
              未答
            </span>
            <span>
              <i style={{ background: '#C89B3C' }} />
              标记
            </span>
          </div>
          <div className="m-sheet-save">
            <BookOutlined /> 答案每 20 秒自动保存，交卷后不可再修改。
          </div>
        </div>

        <Button danger type="primary" size="large" block loading={submitting} onClick={() => { setSheetOpen(false); doSubmit(); }}>
          交卷并结束作答
        </Button>
      </Drawer>

      {/* ---------------- 草稿纸（仅本机，不参与阅卷） ---------------- */}
      <Drawer
        title={`草稿纸 · 第 ${cur + 1} 题`}
        placement="bottom"
        height="82%"
        open={draftOpen}
        onClose={() => setDraftOpen(false)}
        styles={{ body: { display: 'flex', flexDirection: 'column' } }}
      >
        <div className="m-hint" style={{ marginBottom: 8 }}>
          {q.stem}
        </div>
        <Input.TextArea
          style={{ flex: 1, minHeight: 140, fontSize: 16, lineHeight: 1.7 }}
          value={drafts[q.qid] || ''}
          onChange={(e) => writeDraft(q.qid, e.target.value)}
          placeholder="写思路、列公式、拆采分点…"
        />
        <div className="m-hint" style={{ marginTop: 8 }}>
          草稿仅保存在本机浏览器，不参与阅卷、不随答卷上传；换设备或清理缓存后会丢失。本场已有 {Object.keys(drafts).length} 题记录了草稿。
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <Button block size="large" onClick={() => writeDraft(q.qid, '')} disabled={!drafts[q.qid]}>
            清空本题
          </Button>
          <Button block size="large" type="primary" onClick={() => setDraftOpen(false)}>
            完成
          </Button>
        </div>
      </Drawer>
    </div>
  );
}
