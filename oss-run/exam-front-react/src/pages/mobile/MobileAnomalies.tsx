/**
 * 管理员端：AI 异常分析（异常类型分布 + 状态筛选 + 简洁异常卡片）
 *
 * 页面结构：
 * - 顶部「考场行为监测」：场次选择 + 汇总指标；
 * - 「异常类型分布」：2×2 异常类型例数卡片，点选可按类型筛选，右上角「全部已读」；
 * - 状态筛选胶囊：全部 / 待确认 / 已推教师 / 已忽略；
 * - 独立简洁卡片：风险等级 + 姓名学号 + 处置状态、场次/异常标签、教师 + 详情入口；
 * - 点击卡片打开底部详情抽屉（证据、流程线、反馈、处置、已读、作弊复核）。
 *
 * 数据仍按事件去重：
 *   · 异常记录（AI 规则命中）与其「考试异常」通知按学员 + 场次合并，只展示一次；
 *   · 页面切换作弊告警通知与页面切换违规记录按 attemptId 合并为一条；
 *   · 其余通知（错题逾期等）归入「其他通知」。
 */
import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Drawer, Input } from 'antd';
import {
  AlertFilled,
  CheckCircleFilled,
  CheckCircleOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  LineChartOutlined,
  SendOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { cleanNoticeTitle, formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';

type FeedKind = 'anomaly' | 'cheat' | 'notice';

interface FeedEntry {
  key: string;
  kind: FeedKind;
  /** 归属的分布类型 key：异常规则 code / cheat / other */
  types: string[];
  tagLabel: string;
  tagClass: 'red' | 'orange' | 'blue' | 'gray' | 'mint';
  /** 同一异常命中多项规则时，摘要标签上用 +N 表示其余规则 */
  extraFlags: number;
  statusLabel?: string;
  statusClass?: string;
  title: string;
  timeIso: string;
  read: boolean;
  anomaly?: any;
  notice?: any;
  record?: any;
}

/** 异常分布口径（与后端 telemetry.byType 一致，括号内为展示阈值） */
const FLAG_DIST_LABEL: Record<string, string> = {
  same_option: '全选同一选项',
  gibberish_essay: '主观题敷衍乱写',
  fast_submit: '极速交卷(<2分)',
  frequent_switch: '高频切屏(≥3次)'
};
const DIST_ORDER = ['same_option', 'gibberish_essay', 'fast_submit', 'frequent_switch', 'cheat', 'other'];
const DIST_FALLBACK_LABEL: Record<string, string> = {
  ...FLAG_DIST_LABEL,
  cheat: '作弊告警',
  other: '其他通知'
};

/** 通知类型 → 摘要行类型标签（不再出现重复的「系统通知」） */
function noticeTag(n: any): { label: string; cls: FeedEntry['tagClass'] } {
  const type = String(n?.type || '');
  if (type === 'exam_cheat') return { label: '作弊告警', cls: 'red' };
  if (type === 'exam_anomaly') return { label: '考试异常', cls: 'orange' };
  if (type === 'answer_anomaly') return { label: '异常作答', cls: 'orange' };
  if (type === 'wrong_overdue') return { label: '错题逾期', cls: 'blue' };
  const title = String(n?.title || '');
  if (/考试异常预警|异常作答/.test(title)) return { label: '考试异常', cls: 'orange' };
  if (/错题.*逾期/.test(title)) return { label: '错题逾期', cls: 'blue' };
  return { label: '系统通知', cls: 'blue' };
}

/** 是否为异常的镜像通知（历史数据里管理员收件箱曾混入教师端「考试异常预警」通知） */
function isAnomalyNotice(n: any): boolean {
  if (n?.type === 'exam_anomaly') return true;
  if (n?.type === 'exam_cheat') return false;
  const t = String(n?.title || '');
  return /考试异常预警|异常作答|存在异常/.test(t);
}

/** 通知与异常记录是否为同一事件：同一学员 + 同一场次（examId 一致，或标题/正文包含完整场次名） */
function sameEvent(n: any, a: any): boolean {
  const nTitle = String(n?.title || '');
  const nContent = String(n?.content || '');
  const sameStu =
    (n?.studentId && a?.studentId && n.studentId === a.studentId) ||
    (n?.studentName && a?.studentName && n.studentName === a.studentName) ||
    !!(a?.studentName && nTitle.includes(a.studentName));
  if (!sameStu) return false;
  if (n?.examId && a?.examId && n.examId === a.examId) return true;
  return !!(a?.examTitle && (nContent.includes(a.examTitle) || nTitle.includes(a.examTitle)));
}

function tsOf(v: any): number {
  const t = v ? new Date(v).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
}

/** 卡片风险标签 */
function riskBadge(e: FeedEntry): { label: string; cls: string } {
  if (e.kind === 'anomaly') {
    const high = e.anomaly?.riskLevel === 'high';
    return { label: high ? '高风险' : '中风险', cls: high ? 'high' : 'mid' };
  }
  if (e.kind === 'cheat') return { label: '作弊告警', cls: 'high' };
  return { label: e.tagLabel || '系统通知', cls: 'blue' };
}

/** 卡片主标题：姓名（学号） */
function cardName(e: FeedEntry): string {
  const s = e.anomaly || e.record || e.notice;
  if (s?.studentName) return `${s.studentName}（${s.studentNo || '-'}）`;
  return e.title;
}

/** 卡片场次 */
function cardExam(e: FeedEntry): string {
  return String(e.anomaly?.examTitle || e.record?.examTitle || e.notice?.examTitle || '');
}

/** 卡片异常标签列表 */
function cardFlags(e: FeedEntry): string[] {
  if (e.kind === 'anomaly') {
    const labels = (e.anomaly?.flags || []).map((f: any) => String(f?.label || '').trim()).filter(Boolean);
    if (labels.length) return labels;
    return [e.tagLabel];
  }
  if (e.kind === 'cheat') {
    return e.record ? [`累计离开 ${e.record.effectiveLeaveCount ?? 0} 次`] : [e.tagLabel];
  }
  const content = String(e.notice?.content || '').trim();
  return content ? [content.length > 46 ? `${content.slice(0, 46)}…` : content] : [e.tagLabel];
}

/** 卡片底部教师 / 来源 */
function cardTeacher(e: FeedEntry): string {
  return String(e.anomaly?.teacherName || e.notice?.teacherName || (e.kind === 'notice' ? '系统通知' : '考场监测'));
}

export default function MobileAnomalies() {
  const { message } = AntApp.useApp();
  const [examId, setExamId] = useState<string>('ALL');
  const [data, setData] = useState<any>(null);
  const [notices, setNotices] = useState<any>(null);
  const [records, setRecords] = useState<any[]>([]);
  const [drawerEntry, setDrawerEntry] = useState<FeedEntry | null>(null);
  const [busyId, setBusyId] = useState<string>('');
  /** 管理员给教师的反馈说明（随异常确认通知实时推送到教师端通知中心） */
  const [feedbackNote, setFeedbackNote] = useState('');
  /** 异常类型分布当前选中的类型（all / 规则 code / cheat / other） */
  const [typeFilter, setTypeFilter] = useState<string>('all');
  /** 状态筛选（all / pending_confirm / sent_to_teacher / dismissed） */
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [readBusy, setReadBusy] = useState<string>('');
  const [reviewBusy, setReviewBusy] = useState<string>('');
  const [allBusy, setAllBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [noticesError, setNoticesError] = useState(false);
  const [recordsError, setRecordsError] = useState(false);

  const loadAnomalies = (eid = examId) => {
    setLoadError(false);
    return endpoints
      .v2AdminAnomalies(eid)
      .then((r: any) => {
        setData(r);
        setLoadError(false);
      })
      .catch(() => setLoadError(true));
  };
  const loadNotices = () => {
    setNoticesError(false);
    return endpoints
      .v2AdminNotices()
      .then(setNotices)
      .catch(() => setNoticesError(true));
  };
  const loadRecords = (eid = examId) => {
    setRecordsError(false);
    return endpoints
      .proctorRecords(eid)
      .then((r: any) => setRecords(r.items || []))
      .catch(() => setRecordsError(true));
  };
  const reloadAll = (eid = examId) => Promise.all([loadAnomalies(eid), loadNotices(), loadRecords(eid)]);

  useEffect(() => {
    reloadAll(examId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [examId]);

  useEffect(() => {
    setDrawerEntry(null);
    setTypeFilter('all');
    setStatusFilter('all');
  }, [examId]);

  /* 服务端实时同步：学生交卷 / 考试中异常 / 异常作答 / 教师复核 / 管理员已读等事件 → 看板与收件箱自动刷新 */
  useSyncRefresh(
    ['notice.*', 'anomaly.*', 'exam.submitted', 'exam.proctor_event', 'exam.answer_anomaly', 'exam.graded', 'admin.*'],
    () => {
      reloadAll(examId);
    }
  );

  /* ==================== 统一收件箱数据：异常记录 + 作弊告警（通知/记录合并）+ 其他通知，按事件去重 ==================== */
  const feed = useMemo<FeedEntry[]>(() => {
    const anomalies: any[] = data?.items || [];
    /* 选定单个考核场次时，通知同样只保留该场次（examId 一致或标题/正文包含场次名），与异常筛选保持一致 */
    const selectedExam = examId !== 'ALL' ? (data?.exams || []).find((e: any) => e.id === examId) : null;
    const noticeItems: any[] = (notices?.items || []).filter((n: any) => {
      if (!selectedExam) return true;
      if (n?.examId) return n.examId === selectedExam.id;
      const hay = `${n?.examTitle || ''} ${n?.title || ''} ${n?.content || ''}`;
      return !!selectedExam.title && hay.includes(selectedExam.title);
    });
    const recItems: any[] = records || [];
    const entries: FeedEntry[] = [];
    const consumed = new Set<string>();

    const cheatNoticeByAttempt = new Map<string, any>();
    noticeItems
      .filter((n) => n?.type === 'exam_cheat')
      .forEach((n) => {
        if (n?.attemptId && !cheatNoticeByAttempt.has(n.attemptId)) cheatNoticeByAttempt.set(n.attemptId, n);
      });

    /* 1) 作弊告警：页面切换违规记录与同 attemptId 的作弊告警通知合并为一条（只展示一次） */
    recItems.forEach((rec) => {
      const notice = rec?.attemptId ? cheatNoticeByAttempt.get(rec.attemptId) : undefined;
      if (notice) consumed.add(notice.id);
      const reviewStatus = rec?.review?.status || notice?.reviewStatus || '';
      const confirmed = reviewStatus === 'confirmed_cheat';
      const revoked = reviewStatus === 'dismissed_false_positive' || !!notice?.revoked;
      const isCheatRec = rec?.cheatTriggered || rec?.status === 'cheat_suspect';
      entries.push({
        key: `cheat:${rec?.attemptId || `${rec?.studentNo || ''}-${rec?.firstLeaveAt || ''}`}`,
        kind: 'cheat',
        types: ['cheat'],
        tagLabel: '作弊告警',
        tagClass: 'red',
        extraFlags: 0,
        statusLabel: confirmed ? '已确认作弊' : revoked ? '已撤销' : isCheatRec ? '待复核' : '已警告',
        statusClass: confirmed ? 'mint' : revoked ? 'gray' : isCheatRec ? 'orange' : 'gray',
        title: `${rec?.studentName || '学员'}（${rec?.studentNo || '-'}）${rec?.examTitle ? ` · ${rec.examTitle}` : ''}`,
        timeIso: rec?.cheatDetectedAt || rec?.firstLeaveAt || notice?.createdAt || '',
        read: notice ? !!notice.read : true,
        notice,
        record: rec
      });
    });
    noticeItems
      .filter((n) => n?.type === 'exam_cheat' && !consumed.has(n.id))
      .forEach((notice) => {
        consumed.add(notice.id);
        const reviewStatus = notice?.reviewStatus || '';
        const confirmed = reviewStatus === 'confirmed_cheat';
        const revoked = !!notice?.revoked || reviewStatus === 'dismissed_false_positive';
        const name = notice?.studentName ? `${notice.studentName}（${notice.studentNo || '-'}）` : '';
        entries.push({
          key: `cheat:${notice?.attemptId || notice?.id}`,
          kind: 'cheat',
          types: ['cheat'],
          tagLabel: '作弊告警',
          tagClass: 'red',
          extraFlags: 0,
          statusLabel: confirmed ? '已确认作弊' : revoked ? '已撤销' : '待复核',
          statusClass: confirmed ? 'mint' : revoked ? 'gray' : 'orange',
          title: cleanNoticeTitle(notice?.title) || name || '考试作弊告警',
          timeIso: notice?.createdAt || '',
          read: !!notice?.read,
          notice
        });
      });

    /* 2) 异常记录：每条异常只出现一次；历史「考试异常」通知（可能重复多条）合并到对应异常上，不再单独成行 */
    anomalies.forEach((a) => {
      const flags: any[] = a?.flags || [];
      const codes = Array.from(new Set(flags.map((f) => f?.code).filter(Boolean))) as string[];
      const types = codes.length ? codes : ['other'];
      let matched: any;
      for (const n of noticeItems) {
        if (consumed.has(n?.id) || !isAnomalyNotice(n)) continue;
        if (!sameEvent(n, a)) continue;
        /* 同一异常存在多条历史重复通知时优先采用未读的一条，避免遗漏未读提醒 */
        if (!matched || (matched.read && !n.read)) matched = n;
      }
      if (matched) consumed.add(matched.id);
      /* 异常显式已读/未读落库时以异常为准；历史未落库（null）时沿用合并通知的已读状态，其次按处置状态推断 */
      const read =
        a?.read === null || a?.read === undefined
          ? matched
            ? !!matched.read
            : a?.status !== 'pending_confirm'
          : !!a.read;
      entries.push({
        key: `anomaly:${a?.id}`,
        kind: 'anomaly',
        types,
        tagLabel: flags[0]?.label || DIST_FALLBACK_LABEL[types[0]] || '异常行为',
        tagClass: a?.riskLevel === 'high' ? 'red' : 'orange',
        extraFlags: Math.max(0, flags.length - 1),
        statusLabel:
          a?.status === 'pending_confirm' ? '待确认' : a?.status === 'sent_to_teacher' ? '已推教师' : '已忽略',
        statusClass: a?.status === 'pending_confirm' ? 'orange' : a?.status === 'sent_to_teacher' ? 'mint' : 'gray',
        title: `${a?.studentName || '学员'}（${a?.studentNo || '-'}）${a?.examTitle ? ` · ${a.examTitle}` : ''}`,
        timeIso: a?.createdAt || '',
        read,
        anomaly: a,
        notice: matched
      });
    });
    /* 同一异常的重复历史通知（已合并到异常行）全部消化，避免遗漏成「其他通知」重复出现 */
    noticeItems.forEach((n) => {
      if (!consumed.has(n?.id) && isAnomalyNotice(n) && anomalies.some((a) => sameEvent(n, a))) consumed.add(n.id);
    });

    /* 3) 其余通知：错题逾期等系统通知，归入「其他通知」；完全相同的历史重复通知只保留一条 */
    const seenNotice = new Set<string>();
    noticeItems.forEach((n) => {
      if (consumed.has(n?.id) || n?.type === 'exam_cheat') return;
      consumed.add(n.id);
      const dedupeKey = `${n?.type || ''}|${n?.title || ''}|${n?.content || ''}`;
      if (seenNotice.has(dedupeKey)) return;
      seenNotice.add(dedupeKey);
      const tag = noticeTag(n);
      entries.push({
        key: `notice:${n?.id}`,
        kind: 'notice',
        types: ['other'],
        tagLabel: tag.label,
        tagClass: tag.cls,
        extraFlags: 0,
        title: cleanNoticeTitle(n?.title) || tag.label,
        timeIso: n?.createdAt || '',
        read: !!n?.read,
        notice: n
      });
    });

    entries.sort((x, y) => tsOf(y.timeIso) - tsOf(x.timeIso));
    return entries;
  }, [data, notices, records, examId]);

  /* 异常分布统计（按统一列表口径计数：一条异常命中多项规则时分别计入对应类型，与筛选结果严格一致） */
  const typeCounts = useMemo(() => {
    const counts = new Map<string, number>();
    feed.forEach((e) => e.types.forEach((t) => counts.set(t, (counts.get(t) || 0) + 1)));
    return counts;
  }, [feed]);
  const flagLabelByCode = useMemo(() => {
    const map: Record<string, string> = {};
    (data?.items || []).forEach((a: any) => {
      (a?.flags || []).forEach((f: any) => {
        if (f?.code && f?.label && !map[f.code]) map[f.code] = f.label;
      });
    });
    return map;
  }, [data]);
  /* 固定 4 项异常类型（与第二张图一致）；仅在确实存在作弊/其他通知时补充对应格子，保证筛选能力不丢失 */
  const distTiles = useMemo(() => {
    const base = Object.keys(FLAG_DIST_LABEL).map((key) => ({
      key,
      label: FLAG_DIST_LABEL[key],
      count: typeCounts.get(key) || 0
    }));
    const extras = [...DIST_ORDER, ...Array.from(typeCounts.keys())]
      .filter((k, i, arr) => !FLAG_DIST_LABEL[k] && arr.indexOf(k) === i && (typeCounts.get(k) || 0) > 0)
      .map((k) => ({
        key: k,
        label: DIST_FALLBACK_LABEL[k] || flagLabelByCode[k] || k,
        count: typeCounts.get(k) || 0
      }));
    return [...base, ...extras];
  }, [typeCounts, flagLabelByCode]);
  const activeType = distTiles.some((o) => o.key === typeFilter) ? typeFilter : 'all';
  const typeMatched = activeType === 'all' ? feed : feed.filter((e) => e.types.includes(activeType));

  /* 状态筛选：全部 / 待确认 / 已推教师 / 已忽略（异常口径，与第二张图一致） */
  const statusOptions = useMemo(() => {
    const anom = typeMatched.filter((e) => e.kind === 'anomaly' && e.anomaly);
    return [
      { key: 'all', label: '全部', count: typeMatched.length },
      { key: 'pending_confirm', label: '待确认', count: anom.filter((e) => e.anomaly.status === 'pending_confirm').length },
      { key: 'sent_to_teacher', label: '已推教师', count: anom.filter((e) => e.anomaly.status === 'sent_to_teacher').length },
      { key: 'dismissed', label: '已忽略', count: anom.filter((e) => e.anomaly.status === 'dismissed').length }
    ];
  }, [typeMatched]);
  const activeStatus = statusOptions.some((o) => o.key === statusFilter) ? statusFilter : 'all';
  const visibleFeed =
    activeStatus === 'all'
      ? typeMatched
      : typeMatched.filter((e) => e.kind === 'anomaly' && e.anomaly?.status === activeStatus);
  const unreadCount = feed.filter((e) => !e.read).length;

  /* ==================== 已读 / 处置操作 ==================== */
  const readKeyOf = (e: FeedEntry) =>
    e.kind === 'anomaly' && e.anomaly ? `anomaly:${e.anomaly.id}` : e.notice ? `notice:${e.notice.id}` : '';

  const toggleEntryRead = async (e: FeedEntry) => {
    const key = readKeyOf(e);
    if (!key || readBusy) return;
    const nextRead = !e.read;
    setReadBusy(key);
    try {
      if (e.kind === 'anomaly' && e.anomaly) {
        await endpoints.v2ReadAdminAnomaly(e.anomaly.id, nextRead);
        message.success(nextRead ? '已标记为已读' : '已恢复为未读，可重新标记');
        await Promise.all([loadAnomalies(examId), e.notice ? loadNotices() : Promise.resolve()]);
      } else if (e.notice) {
        await endpoints.v2ReadAdminNotice(e.notice.id, nextRead);
        message.success(nextRead ? '已标记为已读' : '已恢复为未读，可重新标记');
        await loadNotices();
      }
    } finally {
      setReadBusy('');
    }
  };

  /* 全部已读：异常通知 + 其他通知一次性标为已读 */
  const markAllRead = async () => {
    if (allBusy) return;
    const pending = unreadCount;
    setAllBusy(true);
    try {
      await Promise.all([endpoints.v2ReadAllAdminAnomalies(), endpoints.v2ReadAllAdminNotices()]);
      message.success(pending > 0 ? `已将 ${pending} 条未读通知标为已读` : '通知均已读');
      await reloadAll(examId);
    } finally {
      setAllBusy(false);
    }
  };

  const reviewRecord = async (rec: any, action: 'confirm_cheat' | 'dismiss' | 'withdraw') => {
    const attemptId = rec?.attemptId;
    if (!attemptId) return;
    setReviewBusy(attemptId);
    try {
      await endpoints.proctorReview(attemptId, { action });
      message.success(
        action === 'withdraw'
          ? '已撤回复核结论，恢复为待复核并同步管理员端与教师端'
          : action === 'dismiss'
            ? '已撤销该页面切换告警（误报），教师端通知同步标记已撤销'
            : '已确认作弊嫌疑成立，复核状态已同步两端'
      );
      await Promise.all([loadRecords(examId), loadNotices()]);
    } finally {
      setReviewBusy('');
    }
  };

  const handleAction = async (
    item: any,
    action: 'send_teacher' | 'dismiss' | 'withdraw_push' | 'restore',
    note = ''
  ) => {
    setBusyId(item.id);
    try {
      const text = note.trim();
      await endpoints.v2ConfirmAnomaly(item.id, { action, ...(text ? { note: text } : {}) });
      message.success(
        action === 'send_teacher'
          ? `已确认并实时推送给教师（${item.teacherName || '对应导员'}）${text ? '，含反馈说明' : ''}`
          : action === 'withdraw_push'
            ? '已撤回推送给教师的通知，教师端对应消息已同步移除'
            : action === 'restore'
              ? '已取消忽略，异常恢复为「待确认」'
              : '已标记为正常，忽略本次异常通知'
      );
      setDrawerEntry(null);
      setFeedbackNote('');
      await reloadAll(examId);
    } finally {
      setBusyId('');
    }
  };

  if (!data) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="AI 异常分析加载失败"
            description="请检查网络连接后重试，已有的异常记录不会丢失"
            onRetry={() => reloadAll(examId)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载 AI 异常分析…" minHeight={280} />;
  }

  const exams: any[] = data.exams || [];
  const s = data.summary || {};
  const t = data.telemetry || {};
  const detail = drawerEntry?.anomaly || null;

  /* 抽屉里的「标记已读 / 已读」按钮（与卡片状态保持一致） */
  const readButton = (e: FeedEntry) => {
    const key = readKeyOf(e);
    if (!key) return null;
    return (
      <button
        type="button"
        className={`kb-pill-btn notice-read-toggle${e.read ? ' done' : ' pri'}`}
        disabled={readBusy === key}
        aria-pressed={e.read}
        title={e.read ? '再次点击可恢复为未读' : undefined}
        onClick={() => toggleEntryRead(e)}
      >
        {e.read ? <CheckCircleFilled /> : <CheckCircleOutlined />}
        <span>{e.read ? '已读' : '标记已读'}</span>
      </button>
    );
  };

  const openDrawer = (e: FeedEntry) => {
    setDrawerEntry(e);
    setFeedbackNote(String(e.anomaly?.feedbackNote || ''));
  };

  const renderEntryBody = (e: FeedEntry) => {
    if (e.kind === 'cheat') {
      const rec = e.record;
      const notice = e.notice;
      const confirmed = e.statusLabel === '已确认作弊';
      const revoked = e.statusLabel === '已撤销';
      const isCheatRec = rec ? !!rec.cheatTriggered || rec.status === 'cheat_suspect' : true;
      const attemptId = rec?.attemptId || notice?.attemptId || '';
      return (
        <div className="notice-inbox-body">
          {rec ? (
            <div
              className="notice-inbox-content"
              style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 12 }}
            >
              <div>
                考试：{rec.examTitle || rec.examId} · 累计离开 {rec.effectiveLeaveCount} 次
              </div>
              <div>
                首次离开：{rec.firstLeaveAt ? formatDateTime(rec.firstLeaveAt) : '-'}
                {rec.cheatDetectedAt ? ` · 判定时间：${formatDateTime(rec.cheatDetectedAt)}` : ''}
              </div>
              {rec.autoSubmitted && (
                <div style={{ color: '#a8071a', fontWeight: 600 }}>
                  自动交卷：{rec.autoSubmittedAt ? formatDateTime(rec.autoSubmittedAt) : '已提交'} · 作答已锁定
                  {rec.submission &&
                  rec.submission.totalScore !== null &&
                  rec.submission.totalScore !== undefined
                    ? ` · 当前得分 ${rec.submission.totalScore} 分`
                    : ''}
                </div>
              )}
              {(rec.timeline || []).length > 0 && (
                <div>
                  时间线：
                  {(rec.timeline || [])
                    .map(
                      (tl: any) =>
                        `${formatDateTime(tl.leaveAt)} ${tl.methodLabel || tl.method}${tl.offline ? '（离线补报）' : ''}`
                    )
                    .join('；')}
                </div>
              )}
              <div>
                复核状态：
                <b className={confirmed ? 'nt-danger' : revoked ? '' : 'nt-danger'}>
                  {confirmed ? '已确认作弊' : revoked ? '已撤销误报' : '待复核'}
                </b>
              </div>
              {rec.review && rec.review.byName && rec.review.status !== 'pending_review' && (
                <div>
                  复核人：{rec.review.byName} · {rec.review.status === 'confirmed_cheat' ? '确认作弊' : '撤销误报'}
                  {rec.review.note ? `（${rec.review.note}）` : ''}
                </div>
              )}
            </div>
          ) : (
            <div className="notice-inbox-content">{notice?.content || '暂无详情'}</div>
          )}
          <div className="notice-inbox-actions">
            {isCheatRec && attemptId && (
              <>
                {!confirmed && !revoked && rec && (
                  <button
                    type="button"
                    className="kb-pill-btn pri"
                    disabled={reviewBusy === attemptId}
                    onClick={() => reviewRecord(rec, 'confirm_cheat')}
                  >
                    <CheckCircleOutlined />
                    <span>确认作弊</span>
                  </button>
                )}
                {!confirmed && !revoked && (
                  <button
                    type="button"
                    className="kb-pill-btn gray"
                    disabled={reviewBusy === attemptId}
                    onClick={() => reviewRecord(rec || { attemptId }, 'dismiss')}
                  >
                    <CloseCircleOutlined />
                    <span>撤销误报</span>
                  </button>
                )}
                {confirmed && (
                  <button
                    type="button"
                    className="kb-pill-btn gray"
                    disabled={reviewBusy === attemptId}
                    onClick={() => reviewRecord(rec || { attemptId }, 'withdraw')}
                  >
                    <CloseCircleOutlined />
                    <span>撤回确认作弊</span>
                  </button>
                )}
                {revoked && (
                  <button
                    type="button"
                    className="kb-pill-btn gray"
                    disabled={reviewBusy === attemptId}
                    onClick={() => reviewRecord(rec || { attemptId }, 'withdraw')}
                  >
                    <CloseCircleOutlined />
                    <span>取消撤销</span>
                  </button>
                )}
              </>
            )}
            {readButton(e)}
          </div>
        </div>
      );
    }

    /* 其他系统通知（错题逾期等） */
    const n = e.notice;
    return (
      <div className="notice-inbox-body">
        <div className="notice-inbox-content">{n?.content || '暂无详情'}</div>
        {n?.examTitle && <div className="notice-inbox-bodymeta">{n.examTitle}</div>}
        <div className="notice-inbox-actions">{readButton(e)}</div>
      </div>
    );
  };

  return (
    <>
      {/* 考场行为监测大盘（内置美观下拉选择考核场次） */}
      <section className="kb-me-hero">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 15, fontWeight: 800 }}>
            <LineChartOutlined style={{ marginRight: 6 }} />
            考场行为监测
          </span>
        </div>

        <div style={{ marginBottom: 12 }}>
          <MobileSelectSheet
            value={examId}
            onChange={(v) => setExamId(v)}
            placeholder="选择考核场次"
            title="选择考核场次"
            ariaLabel="筛选考核场次"
            options={[
              {
                value: 'ALL',
                label: '全部考试',
                desc: `共 ${exams.reduce((acc, e) => acc + (e.totalCount || 0), 0)} 例异常`
              },
              ...exams.map((ex) => ({
                value: ex.id,
                label: ex.title,
                desc: `异常 ${ex.totalCount ?? 0} 例`
              }))
            ]}
          />
        </div>

        <div className="zm-grid4">
          <div className="zm-mini">
            <b>{t.totalEvents || 0}</b>
            <span>行为记录</span>
          </div>
          <div className="zm-mini">
            <b>{s.pendingConfirm || 0}</b>
            <span>待确认</span>
          </div>
          <div className="zm-mini">
            <b>{t.switchScreenTotal || 0}</b>
            <span>累计切屏</span>
          </div>
          <div className="zm-mini">
            <b>{t.abnormalRate ?? 0}%</b>
            <span>异常率</span>
          </div>
        </div>
      </section>

      {/* 异常类型分布：2×2 例数卡片，点选按类型筛选 */}
      <section className="m-card anom-dist-card">
        <div className="anom-dist-head">
          <h3 className="anom-dist-title">异常类型分布</h3>
          {unreadCount > 0 && (
            <button
              type="button"
              className="anom-read-all"
              disabled={allBusy}
              onClick={markAllRead}
            >
              <CheckOutlined />
              <span>{allBusy ? '正在标记…' : '全部已读'}</span>
            </button>
          )}
        </div>
        <div className="anom-dist-grid" role="tablist" aria-label="异常类型分布">
          {distTiles.map((o) => {
            const on = activeType === o.key;
            return (
              <button
                key={o.key}
                type="button"
                role="tab"
                aria-selected={on}
                className={`anom-dist-tile${on ? ' on' : ''}`}
                title={on ? '再次点击取消该类型筛选' : `按「${o.label}」筛选`}
                onClick={() => setTypeFilter(on ? 'all' : o.key)}
              >
                <span>{o.label}</span>
                <b>
                  {o.count}
                  <em>例</em>
                </b>
              </button>
            );
          })}
        </div>
      </section>

      {/* 状态筛选胶囊：全部 / 待确认 / 已推教师 / 已忽略 */}
      <div className="anom-status-chips notice-dist-chips" data-swipe-tabs role="tablist" aria-label="处置状态筛选">
        {statusOptions.map((o) => (
          <button
            key={o.key}
            type="button"
            role="tab"
            aria-selected={activeStatus === o.key}
            className={`anom-status-chip${activeStatus === o.key ? ' on' : ''}`}
            onClick={() => setStatusFilter(o.key)}
          >
            <span>{o.label}</span>
            <em>{o.count}</em>
          </button>
        ))}
      </div>

      {(noticesError || recordsError) && (
        <div className="notice-inbox-error">
          <span>部分通知加载失败</span>
          <button
            type="button"
            onClick={() => {
              if (noticesError) loadNotices();
              if (recordsError) loadRecords(examId);
            }}
          >
            重试
          </button>
        </div>
      )}

      {visibleFeed.length === 0 ? (
        <div className="m-card anom-empty">
          {feed.length === 0 ? '当前考试暂无异常通知' : '该筛选下暂无记录'}
        </div>
      ) : (
        <div className="anom-card-list">
          {visibleFeed.map((e) => {
            const risk = riskBadge(e);
            const flags = cardFlags(e);
            const exam = cardExam(e);
            return (
              <article
                key={e.key}
                className={`m-card anom-card${e.read ? '' : ' unread'}`}
                role="button"
                tabIndex={0}
                aria-label={`${risk.label}，${cardName(e)}，查看详情`}
                onClick={() => openDrawer(e)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    openDrawer(e);
                  }
                }}
              >
                <div className="anom-card-top">
                  {!e.read && <span className="anom-unread-dot" aria-label="未读" />}
                  <span className={`anom-risk ${risk.cls}`}>
                    <AlertFilled />
                    {risk.label}
                  </span>
                  <h4 className="anom-card-name">{cardName(e)}</h4>
                  {e.statusLabel && (
                    <span className={`anom-card-status ${e.statusClass || 'gray'}`}>{e.statusLabel}</span>
                  )}
                </div>
                {exam && (
                  <div className="anom-card-meta">
                    <span>{exam}</span>
                    {flags.length === 1 && <span>{flags[0]}</span>}
                  </div>
                )}
                {flags.length > 1 && <div className="anom-card-flags">{flags.join(' · ')}</div>}
                <div className="anom-card-foot">
                  <span className="anom-card-teacher" title={formatDateTime(e.timeIso)}>
                    {cardTeacher(e)}
                  </span>
                  <span className="anom-card-detail">
                    详情 <span aria-hidden="true">›</span>
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* 详情抽屉：异常证据与流程线 / 作弊复核 / 其他通知正文 */}
      <Drawer
        open={!!drawerEntry}
        onClose={() => setDrawerEntry(null)}
        placement="bottom"
        height="82vh"
        title={drawerEntry ? `${cardName(drawerEntry)} · ${detail ? '异常行为核实' : '通知详情'}` : ''}
        styles={{ body: { padding: '14px 16px 24px', background: '#f5f7fa' } }}
      >
        {drawerEntry && (
          <>
            {detail ? (
              <>
                <div className="m-card">
                  <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>AI 异常行为证据</div>
                  <div
                    style={{
                      background: '#fef2f2',
                      borderRadius: 10,
                      padding: '10px 12px',
                      fontSize: 13,
                      lineHeight: 1.6,
                      color: '#7f1d1d'
                    }}
                  >
                    {detail.aiSummary}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                    {(detail.flags || []).map((f: any) => (
                      <span key={f.code} className="kb-tag red">
                        {f.label}：{f.detail}
                      </span>
                    ))}
                  </div>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(4, 1fr)',
                      gap: 6,
                      marginTop: 10,
                      textAlign: 'center'
                    }}
                  >
                    <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                      <b style={{ display: 'block', fontSize: 14, color: '#1677ff' }}>{detail.metrics?.durationSec}秒</b>
                      <span style={{ fontSize: 12, color: '#6b788e' }}>作答用时</span>
                    </div>
                    <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                      <b style={{ display: 'block', fontSize: 14, color: '#ef4444' }}>{detail.metrics?.switchCount}次</b>
                      <span style={{ fontSize: 12, color: '#6b788e' }}>切屏次数</span>
                    </div>
                    <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                      <b style={{ display: 'block', fontSize: 14, color: '#f97316' }}>
                        {Math.round((detail.metrics?.sameOptionRatio || 0) * 100)}%
                      </b>
                      <span style={{ fontSize: 12, color: '#6b788e' }}>同选占比</span>
                    </div>
                    <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                      <b style={{ display: 'block', fontSize: 14, color: '#111827' }}>{detail.metrics?.essayAvgLen}字</b>
                      <span style={{ fontSize: 12, color: '#6b788e' }}>论述均长</span>
                    </div>
                  </div>
                </div>

                <div className="m-card">
                  <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 10 }}>异常处置流程线</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {(detail.timeline || []).map((step: any, i: number) => (
                      <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                        <span style={{ color: step.done ? '#10b981' : '#cbd5e1', fontSize: 16, marginTop: 1 }}>
                          {step.done ? <CheckCircleFilled /> : <ClockCircleOutlined />}
                        </span>
                        <div>
                          <div style={{ fontSize: 13.5, fontWeight: 700, color: step.done ? '#111827' : '#8c98ad' }}>
                            {step.step}
                          </div>
                          <div style={{ fontSize: 12, color: '#6b788e', marginTop: 2 }}>{step.desc}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {detail.status !== 'dismissed' && (
                  <div className="m-card">
                    <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>
                      {detail.status === 'sent_to_teacher'
                        ? '已推送教师 · 补充反馈（实时推送）'
                        : '反馈给教师的处理意见（选填，随通知实时推送）'}
                    </div>
                    <Input.TextArea
                      rows={3}
                      maxLength={200}
                      showCount
                      placeholder="例如：考试中多次离开页面，请尽快电话联系学员核实情况并加强考前教育"
                      value={feedbackNote}
                      onChange={(e) => setFeedbackNote(e.target.value)}
                    />
                    {detail.status === 'sent_to_teacher' && (
                      <>
                        <button
                          type="button"
                          className="kb-pill-btn pri"
                          style={{ height: 40, justifyContent: 'center', fontSize: 13.5, width: '100%', marginTop: 10 }}
                          disabled={busyId === detail.id}
                          onClick={() => handleAction(detail, 'send_teacher', feedbackNote)}
                        >
                          <SendOutlined />
                          <span>推送反馈给教师</span>
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn gray"
                          style={{ height: 40, justifyContent: 'center', fontSize: 13.5, width: '100%', marginTop: 8 }}
                          disabled={busyId === detail.id}
                          onClick={() => handleAction(detail, 'withdraw_push')}
                        >
                          <CloseCircleOutlined />
                          <span>撤回推送（教师端同步移除）</span>
                        </button>
                      </>
                    )}
                  </div>
                )}

                {detail.status === 'dismissed' && (
                  <div className="m-card">
                    <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 6 }}>该异常已忽略</div>
                    <div style={{ fontSize: 12.5, color: '#6b788e', marginBottom: 10 }}>
                      已标记为误报，未推送给教师；可随时取消忽略恢复为待确认。
                    </div>
                    <button
                      type="button"
                      className="kb-pill-btn gray"
                      style={{ height: 40, justifyContent: 'center', fontSize: 13.5, width: '100%' }}
                      disabled={busyId === detail.id}
                      onClick={() => handleAction(detail, 'restore')}
                    >
                      <CloseCircleOutlined />
                      <span>取消忽略，恢复待确认</span>
                    </button>
                  </div>
                )}

                {detail.status === 'pending_confirm' && (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: 10 }}>
                    <button
                      type="button"
                      className="kb-pill-btn gray"
                      style={{ height: 44, justifyContent: 'center', fontSize: 14 }}
                      disabled={busyId === detail.id}
                      onClick={() => handleAction(detail, 'dismiss')}
                    >
                      <CloseCircleOutlined />
                      <span>误报忽略</span>
                    </button>
                    <button
                      type="button"
                      className="kb-pill-btn pri"
                      style={{ height: 44, justifyContent: 'center', fontSize: 14 }}
                      disabled={busyId === detail.id}
                      onClick={() => handleAction(detail, 'send_teacher', feedbackNote)}
                    >
                      <SendOutlined />
                      <span>确认推送教师</span>
                    </button>
                  </div>
                )}

                <div className="anom-drawer-read">{readButton(drawerEntry)}</div>
              </>
            ) : (
              <div className="m-card">{renderEntryBody(drawerEntry)}</div>
            )}
          </>
        )}
      </Drawer>
    </>
  );
}
