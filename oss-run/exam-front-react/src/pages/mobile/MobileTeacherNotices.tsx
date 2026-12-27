/**
 * 教师端：消息通知中心（精简版）
 * 接收：管理员推送的考试异常预警（exam_anomaly）、学员错题重写逾期提醒（wrong_overdue）、
 *      系统自动检测的页面切换作弊告警（exam_cheat，来自 notice-mq，幂等去重）、
 *      系统自动检测的异常作答提醒（answer_anomaly，来自 notice-mq，含题目/答案/异常类型/触发规则明细）。
 * 同一学员同一题库的错题逾期提醒等重复消息合并为一条，并显示合并条数；
 * 「标记已跟进」覆盖该条消息合并的全部原始记录，「全部已读」一键处理全部未读。
 */
import { useEffect, useState } from 'react';
import { App as AntApp } from 'antd';
import { CaretDownFilled, CheckCircleFilled, CheckCircleOutlined, CheckOutlined, ExclamationCircleFilled } from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSync, useSyncRefresh } from '../../contexts/sync';
import { cleanNoticeTitle, formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';

type NoticeFilter = 'all' | 'wrong_overdue' | 'exam_cheat' | 'answer_anomaly' | 'exam_anomaly';

const FILTERS: { key: NoticeFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'wrong_overdue', label: '错题逾期' },
  { key: 'exam_cheat', label: '作弊告警' },
  { key: 'answer_anomaly', label: '异常作答' },
  { key: 'exam_anomaly', label: '考试预警' }
];

const TYPE_LABEL: Record<string, string> = {
  wrong_overdue: '错题逾期',
  exam_cheat: '作弊告警',
  answer_anomaly: '异常作答',
  exam_anomaly: '考试预警'
};

/** 与服务端一致的合并键：同一学员的错题逾期提醒合并为一条 */
function wrongOverdueCoursesOf(n: any): string[] {
  const out = new Set<string>(Array.isArray(n?.courses) ? n.courses : []);
  const m = String(n?.content || '').match(/《([^》]+)》/);
  if (m) out.add(m[1]);
  return Array.from(out);
}

function noticeGroupKey(n: any): string {
  if (n?.type === 'wrong_overdue') {
    return `wrong_overdue|${n.studentId || n.studentName || ''}`;
  }
  if ((n?.type === 'exam_cheat' || n?.type === 'answer_anomaly') && n.attemptId) {
    return `${n.type}|${n.attemptId}`;
  }
  return `${n?.type || ''}|${String(n?.title || '').trim()}|${String(n?.content || '').trim()}`;
}

/** 防御性合并重复通知：即使旧数据或离线包里仍存在重复记录，也只展示一条 */
function mergeNotices(items: any[]): any[] {
  const map = new Map<string, any>();
  for (const n of items || []) {
    const key = noticeGroupKey(n);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, {
        ...n,
        ids: [n.id],
        mergedCount: Math.max(1, Number(n.mergedCount) || 1),
        courses: wrongOverdueCoursesOf(n),
        unread: !n.read
      });
      continue;
    }
    prev.ids.push(n.id);
    prev.mergedCount += 1;
    prev.courses = Array.from(new Set([...wrongOverdueCoursesOf(prev), ...wrongOverdueCoursesOf(n)]));
    prev.unread = prev.unread || !n.read;
    const t = Date.parse(n.createdAt || '');
    const pt = Date.parse(prev.createdAt || '');
    if (Number.isFinite(t) && (!Number.isFinite(pt) || t > pt)) {
      const carry = { ids: prev.ids, mergedCount: prev.mergedCount, unread: prev.unread };
      Object.assign(prev, n, carry);
    }
  }
  return Array.from(map.values())
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''))
    .map((x) => ({ ...x, read: !x.unread }));
}

export default function MobileTeacherNotices() {
  const { message } = AntApp.useApp();
  const [data, setData] = useState<any>(null);
  const [filter, setFilter] = useState<NoticeFilter>('all');
  const [busyId, setBusyId] = useState('');
  const [allBusy, setAllBusy] = useState(false);
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const [loadError, setLoadError] = useState(false);

  const load = () => {
    setLoadError(false);
    endpoints
      .v2TeacherNotices()
      .then(setData)
      .catch(() => setLoadError(true));
  };

  useEffect(() => {
    load();
  }, []);

  /* 服务端实时同步：管理员反馈学生异常、考生异常作答/作弊告警、错题逾期等新通知到达时自动刷新列表 */
  useSyncRefresh(['notice.*', 'anomaly.*', 'exam.proctor_event', 'exam.answer_anomaly'], () => load(), 250);

  const { subscribe } = useSync();
  useEffect(
    () =>
      subscribe(['notice.created'], (ev) => {
        const title = String(ev.data?.title || ev.data?.studentName || '').trim();
        if (title) message.info(`收到新通知：${title}`.slice(0, 60));
      }),
    [subscribe, message]
  );

  if (!data) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="消息通知加载失败"
            description="请检查网络连接后重试，未读提醒不会丢失"
            onRetry={load}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载消息通知…" minHeight={280} />;
  }

  const all = mergeNotices(data.items || []);
  const items = filter === 'all' ? all : all.filter((x) => x.type === filter);
  const unreadCount = all.filter((x) => x.unread).length;

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  /* 标记已跟进 / 再次点击恢复未读，覆盖该条合并消息对应的全部原始记录 */
  const toggleRead = async (n: any) => {
    if (busyId) return;
    const nextRead = !!n.unread;
    setBusyId(n.id);
    try {
      for (const id of n.ids || [n.id]) {
        await endpoints.v2ReadTeacherNotice(id, nextRead);
      }
      message.success(nextRead ? '已标记为已读跟进' : '已恢复为未读，可重新标记跟进');
      load();
    } finally {
      setBusyId('');
    }
  };

  const markAllRead = async () => {
    if (allBusy || unreadCount === 0) return;
    setAllBusy(true);
    try {
      const r: any = await endpoints.v2ReadAllTeacherNotices();
      const n = Number(r?.updated || 0);
      message.success(n > 0 ? `已将全部 ${n} 条提醒标为已跟进` : '所有提醒均已跟进');
      load();
    } finally {
      setAllBusy(false);
    }
  };

  const confirmCheat = async (n: any) => {
    if (!n.attemptId) return;
    setBusyId(n.id);
    try {
      await endpoints.proctorReview(n.attemptId, { action: 'confirm_cheat' });
      if (n.unread) await endpoints.v2ReadTeacherNotice(n.id).catch(() => {});
      message.success('已确认作弊，该答卷复核状态已同步');
      load();
    } finally {
      setBusyId('');
    }
  };

  /* 撤回已确认作弊 / 取消撤销误报：复核状态恢复为待复核，管理员端同步还原 */
  const withdrawCheat = async (n: any) => {
    if (!n.attemptId) return;
    setBusyId(n.id);
    try {
      await endpoints.proctorReview(n.attemptId, { action: 'withdraw' });
      message.success('已撤回复核结论，恢复为待复核并同步管理员端');
      load();
    } finally {
      setBusyId('');
    }
  };

  return (
    <>
      <div className="nt-head">
        <div className="nt-head-title">
          <span>{unreadCount > 0 ? `${unreadCount} 条未读` : '全部已跟进'}</span>
        </div>
        <button
          type="button"
          className="notice-read-all"
          disabled={allBusy || unreadCount === 0}
          onClick={markAllRead}
        >
          <CheckOutlined />
          <span>{allBusy ? '处理中…' : '全部已读'}</span>
        </button>
      </div>

      <div className="m-chips nt-filters" data-swipe-tabs>
        {FILTERS.map(({ key, label }) => (
          <button key={key} type="button" className={`m-chip${filter === key ? ' on' : ''}`} onClick={() => setFilter(key)}>
            {label}
            {key === 'all' && all.length > 0 ? ` ${all.length}` : ''}
          </button>
        ))}
      </div>

      {items.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty description="暂时没有通知消息" />
        </div>
      ) : (
        items.map((n) => {
          const isAnomaly = n.type === 'exam_anomaly';
          const isCheat = n.type === 'exam_cheat';
          const isAnswerAnomaly = n.type === 'answer_anomaly';
          const answerAnomalies: any[] = isAnswerAnomaly && Array.isArray(n.anomalies) ? n.anomalies : [];
          const revoked = isCheat && (n.revoked || n.reviewStatus === 'dismissed_false_positive');
          const confirmed = isCheat && n.reviewStatus === 'confirmed_cheat';
          const tagColor = isCheat || isAnswerAnomaly || isAnomaly ? 'red' : 'orange';
          const open = expandedIds.includes(n.id);
          const merged = Number(n.mergedCount) || 1;
          return (
            <article
              key={n.id}
              className={`nt-item${n.unread ? ' unread' : ''}${open ? ' open' : ''}`}
            >
              <div
                className="nt-item-head"
                role="button"
                tabIndex={0}
                aria-expanded={open}
                aria-label={`${cleanNoticeTitle(n.title) || '通知'}，${open ? '收起详情' : '展开查看详情'}`}
                onClick={() => toggleExpand(n.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleExpand(n.id);
                  }
                }}
              >
                <span className={`nt-tag ${tagColor}`}>{TYPE_LABEL[n.type] || '通知'}</span>
                {merged > 1 && <span className="nt-merge">×{merged}</span>}
                <CaretDownFilled className={`notice-caret${open ? ' open' : ''}`} aria-hidden="true" />
                <h4 className="nt-title">{cleanNoticeTitle(n.title)}</h4>
              </div>

              {open && (
                <div className="nt-body">
                  <p className="nt-content">{n.content}</p>

                  {merged > 1 && (
                    <div className="nt-merge-tip">
                      同类提醒已合并 {merged} 条 · 最近一次 {formatDateTime(n.createdAt)}
                    </div>
                  )}

                  {n.type === 'wrong_overdue' && Array.isArray(n.courses) && n.courses.length > 0 && (
                    <div className="nt-merge-tip">
                      涉及题库：{n.courses.slice(0, 3).join('、')}
                      {n.courses.length > 3 ? ` 等 ${n.courses.length} 个` : ''}
                    </div>
                  )}

                  {isAnomaly && n.feedbackNote && (
                    <div className="nt-note green">
                      <b>管理员反馈：</b>
                      {n.feedbackNote}
                    </div>
                  )}

                  {isCheat && (
                    <div className="nt-detail">
                      <div>考生：{n.studentName || '-'}（{n.studentNo || '-'}） · 院系：{n.dept || '-'}</div>
                      <div>考试：{n.examTitle || '-'}</div>
                      <div>{n.triggerMethod === 'floating_window' ? '累计小窗' : '累计离开'}：<b className="nt-danger">{n.leaveCount || 2} 次</b></div>
                      <div>首次离开：{n.firstLeaveAt ? formatDateTime(n.firstLeaveAt) : '-'}</div>
                      <div>判定时间：{n.cheatDetectedAt ? formatDateTime(n.cheatDetectedAt) : '-'}</div>
                      <div>
                        触发方式：{n.triggerMethodLabel || n.triggerMethod || '-'} · 处置：
                        {n.autoSubmitted ? '已自动交卷并锁定作答、成绩待复核' : '作弊嫌疑、成绩待复核'}
                      </div>
                      {n.autoSubmitted && (
                        <div className="nt-danger">
                          自动交卷：{n.autoSubmittedAt ? formatDateTime(n.autoSubmittedAt) : '已提交'} · 作答已锁定
                          {n.totalScore !== null && n.totalScore !== undefined ? ` · 当前得分 ${n.totalScore} 分` : ''}
                        </div>
                      )}
                      <div>
                        复核状态：
                        <b className={confirmed ? 'nt-danger' : ''}>
                          {confirmed ? '已确认作弊' : revoked ? '已撤销误报' : '待复核'}
                        </b>
                      </div>
                    </div>
                  )}

                  {isAnswerAnomaly && (
                    <div className="nt-detail">
                      <div>考生：{n.studentName || '-'}（{n.studentNo || '-'}） · 院系：{n.dept || '-'}</div>
                      <div>考试：{n.examTitle || '-'}</div>
                      <div>
                        异常项：<b className="nt-danger">{n.anomalyCount || answerAnomalies.length} 项</b> ·
                        风险等级：<b className={n.riskLevel === 'high' ? 'nt-danger' : ''}>{n.riskLevel === 'high' ? '高' : '中'}</b>
                      </div>
                      {answerAnomalies.slice(0, 6).map((a: any) => (
                        <div
                          key={`${a.id || ''}-${a.questionId || ''}-${a.anomalyType || ''}`}
                          className="nt-detail-row"
                        >
                          <div className="nt-detail-title">
                            {a.anomalyType === 'fast_submit' ? '整卷' : `第 ${a.questionNo || '-'} 题`} ·{' '}
                            {a.anomalyType === 'fast_submit' ? '作答用时' : (a.questionTypeLabel || a.questionType || '-')} ·{' '}
                            <span className="nt-danger">{a.anomalyLabel || a.anomalyType}</span>
                            {a.occurrences > 1 ? `（触发 ${a.occurrences} 次）` : ''}
                          </div>
                          {a.questionStem && (
                            <div className="nt-muted">题干：{a.questionStem}</div>
                          )}
                          <div>
                            答案内容：
                            <span className="nt-danger">{a.answerPreview || (Array.isArray(a.answer) ? a.answer.join(' / ') : String(a.answer ?? '（空）'))}</span>
                          </div>
                          <div className="nt-muted">
                            触发规则：{a.rule?.label || a.anomalyLabel || a.ruleId || '-'}
                            {a.rule?.id ? `（${a.rule.id}）` : ''}
                            {a.rule?.threshold ? ` · 阈值 ${a.rule.threshold}` : ''}
                            {a.rule?.actual ? ` · 实际 ${a.rule.actual}` : ''}
                            {a.answerAt ? ` · ${formatDateTime(a.answerAt)}` : ''}
                          </div>
                        </div>
                      ))}
                      {answerAnomalies.length > 6 && (
                        <div className="nt-muted">其余 {answerAnomalies.length - 6} 项异常已记录，可在异常作答明细中查看</div>
                      )}
                    </div>
                  )}

                  <div className="nt-foot">
                    <span className="nt-time">{formatDateTime(n.createdAt)}</span>
                    <span className="nt-ops">
                      {isCheat && n.attemptId && !revoked && !confirmed && (
                        <button
                          type="button"
                          className="kb-pill-btn"
                          disabled={busyId === n.id}
                          onClick={() => confirmCheat(n)}
                        >
                          <ExclamationCircleFilled />
                          <span>确认作弊</span>
                        </button>
                      )}
                      {isCheat && n.attemptId && (confirmed || revoked) && (
                        <button
                          type="button"
                          className="kb-pill-btn gray"
                          disabled={busyId === n.id}
                          onClick={() => withdrawCheat(n)}
                        >
                          <ExclamationCircleFilled />
                          <span>{confirmed ? '撤回确认作弊' : '取消撤销'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className={`kb-pill-btn${n.read ? ' done' : ' pri'}`}
                        disabled={busyId === n.id}
                        aria-pressed={!!n.read}
                        onClick={() => toggleRead(n)}
                      >
                        {n.read ? <CheckCircleFilled /> : <CheckCircleOutlined />}
                        <span>{n.read ? '已跟进' : '标记已跟进'}</span>
                      </button>
                    </span>
                  </div>
                </div>
              )}
            </article>
          );
        })
      )}
    </>
  );
}
