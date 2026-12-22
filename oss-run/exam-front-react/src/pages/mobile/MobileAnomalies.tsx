/**
 * 管理员端：分考试统计 AI 异常分析 & 科学处置流程线详情（可点击单条查看并核实推送教师）
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Drawer, Input } from 'antd';
import {
  AlertFilled,
  CheckCircleFilled,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  LineChartOutlined,
  SendOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';

export default function MobileAnomalies() {
  const { message } = AntApp.useApp();
  const [examId, setExamId] = useState<string>('ALL');
  const [data, setData] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending_confirm' | 'sent_to_teacher' | 'dismissed'>('all');
  const [detail, setDetail] = useState<any>(null);
  const [busyId, setBusyId] = useState<string>('');
  /** 管理员给教师的反馈说明（随异常确认通知实时推送到教师端通知中心） */
  const [feedbackNote, setFeedbackNote] = useState('');
  /* 管理员收件箱（页面切换作弊告警等系统自动通知）与页面切换违规记录 */
  const [notices, setNotices] = useState<any>(null);
  const [records, setRecords] = useState<any[]>([]);
  const [reviewBusy, setReviewBusy] = useState('');
  const [noticeBusy, setNoticeBusy] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [noticesError, setNoticesError] = useState(false);
  const [recordsError, setRecordsError] = useState(false);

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
  const load = (eid = examId) => {
    setLoadError(false);
    endpoints
      .v2AdminAnomalies(eid)
      .then((r: any) => {
        setData(r);
        setLoadError(false);
      })
      .catch(() => setLoadError(true));
    loadRecords(eid);
  };

  useEffect(() => {
    load(examId);
    loadNotices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [examId]);

  /* 服务端实时同步：学生交卷 / 考试中异常 / 异常作答 / 教师复核 / 管理员已读等事件 → 异常看板与收件箱自动刷新 */
  useSyncRefresh(
    ['notice.*', 'anomaly.*', 'exam.submitted', 'exam.proctor_event', 'exam.answer_anomaly', 'exam.graded', 'admin.*'],
    () => {
      load(examId);
      loadNotices();
      loadRecords(examId);
    }
  );

  const readNotice = async (n: any) => {
    if (n.read) return;
    setNoticeBusy(n.id);
    try {
      await endpoints.v2ReadAdminNotice(n.id);
      await loadNotices();
    } finally {
      setNoticeBusy('');
    }
  };

  const reviewRecord = async (rec: any, action: 'confirm_cheat' | 'dismiss') => {
    const attemptId = rec.attemptId;
    if (!attemptId) return;
    setReviewBusy(attemptId);
    try {
      await endpoints.proctorReview(attemptId, { action });
      message.success(
        action === 'dismiss'
          ? '已撤销该页面切换告警（误报），教师端通知同步标记已撤销'
          : '已确认作弊嫌疑成立，复核状态已同步两端'
      );
      await loadRecords(examId);
      await loadNotices();
    } finally {
      setReviewBusy('');
    }
  };

  if (!data) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="AI 异常分析加载失败"
            description="请检查网络连接后重试，已有的异常记录不会丢失"
            onRetry={() => load(examId)}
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
  const all: any[] = data.items || [];
  const items = statusFilter === 'all' ? all : all.filter((x) => x.status === statusFilter);

  const handleAction = async (item: any, action: 'send_teacher' | 'dismiss', note = '') => {
    setBusyId(item.id);
    try {
      const text = note.trim();
      await endpoints.v2ConfirmAnomaly(item.id, { action, ...(text ? { note: text } : {}) });
      message.success(
        action === 'send_teacher'
          ? `已确认并实时推送给教师（${item.teacherName || '对应导员'}）${text ? '，含反馈说明' : ''}`
          : '已标记为正常，忽略本次预警'
      );
      setDetail(null);
      setFeedbackNote('');
      load(examId);
      loadNotices();
    } finally {
      setBusyId('');
    }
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
          <div className="zm-mini"><b>{t.totalEvents || 0}</b><span>行为记录</span></div>
          <div className="zm-mini"><b>{s.pendingConfirm || 0}</b><span>待确认</span></div>
          <div className="zm-mini"><b>{t.switchScreenTotal || 0}</b><span>累计切屏</span></div>
          <div className="zm-mini"><b>{t.abnormalRate ?? 0}%</b><span>异常率</span></div>
        </div>
      </section>

      {/* 管理员端通知收件箱：页面切换作弊告警等系统自动通知 */}
      <div className="m-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <div className="m-card-title" style={{ marginBottom: 0 }}>
            通知收件箱
            {notices && notices.unreadCount > 0 && (
              <span className="kb-tag red" style={{ marginLeft: 8 }}>
                {notices.unreadCount} 条未读
              </span>
            )}
          </div>
        </div>
        {noticesError ? (
          <PageError
            compact
            title="通知收件箱加载失败"
            description="重试可恢复最新通知"
            onRetry={() => loadNotices()}
            style={{ marginBottom: 0 }}
          />
        ) : !notices || (notices.items || []).length === 0 ? (
          <div style={{ fontSize: 12.5, color: '#8a97ad', padding: '6px 0' }}>暂无系统自动通知</div>
        ) : (
          (notices.items || []).slice(0, 8).map((n: any) => {
            const isCheat = n.type === 'exam_cheat';
            const revoked = n.revoked || n.reviewStatus === 'dismissed_false_positive';
            const confirmed = n.reviewStatus === 'confirmed_cheat';
            return (
              <div key={n.id} style={{ padding: '9px 0', borderTop: '1px dashed #eef2f8' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {!n.read && (
                    <span style={{ width: 7, height: 7, borderRadius: 99, background: '#ef4444', display: 'inline-block' }} />
                  )}
                  <span className={`kb-tag ${isCheat ? 'red' : 'orange'}`}>{isCheat ? '作弊告警' : '系统通知'}</span>
                  <b style={{ fontSize: 12.5, color: '#1c2434', flex: 1, minWidth: 0 }}>{n.title}</b>
                </div>
                <div style={{ fontSize: 12, color: '#5b6b82', lineHeight: 1.6, marginTop: 5 }}>{n.content}</div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 7, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 12, color: '#8a97ad' }}>
                    {n.examTitle || ''} · {confirmed ? '已确认作弊' : revoked ? '已撤销（误报）' : isCheat ? (n.autoSubmitted ? '已自动交卷 · 待复核' : '待复核') : '系统通知'}
                  </span>
                  <span style={{ flex: 1 }} />
                  {isCheat && n.attemptId && !revoked && (
                    <button
                      type="button"
                      className="kb-pill-btn"
                      disabled={reviewBusy === n.attemptId}
                      onClick={() => reviewRecord(n, 'dismiss')}
                    >
                      <CloseCircleOutlined />
                      <span>撤销误报</span>
                    </button>
                  )}
                  {!n.read && (
                    <button
                      type="button"
                      className="kb-pill-btn pri"
                      disabled={noticeBusy === n.id}
                      onClick={() => readNotice(n)}
                    >
                      <CheckCircleOutlined />
                      <span>标记已读</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* 页面切换作弊记录：自动判定记录置顶展示，支持管理员确认作弊/撤销误报 */}
      <div className="m-card">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
          <div className="m-card-title" style={{ marginBottom: 0 }}>页面切换作弊记录（置顶）</div>
          <span className="kb-tag red">自动判定 · 页面切换</span>
        </div>
        {recordsError ? (
          <PageError
            compact
            title="页面切换记录加载失败"
            description="重试可恢复最新记录"
            onRetry={() => loadRecords(examId)}
            style={{ marginBottom: 0 }}
          />
        ) : records.length === 0 ? (
          <div style={{ fontSize: 12.5, color: '#8a97ad', padding: '6px 0' }}>暂无页面切换违规记录</div>
        ) : (
          records.slice(0, 10).map((rec: any) => {
            const revoked = rec.review && rec.review.status === 'dismissed_false_positive';
            const confirmed = rec.review && rec.review.status === 'confirmed_cheat';
            const isCheatRec = rec.cheatTriggered || rec.status === 'cheat_suspect';
            return (
              <div key={rec.attemptId} style={{ padding: '10px 0', borderTop: '1px dashed #eef2f8' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span className={`kb-tag ${isCheatRec ? 'red' : 'orange'}`}>
                    <AlertFilled style={{ marginRight: 3 }} />
                    自动判定 · 页面切换 {rec.effectiveLeaveCount} 次
                  </span>
                  <b style={{ fontSize: 13, color: '#1c2434' }}>
                    {rec.studentName}（{rec.studentNo}）
                  </b>
                  <span className={`kb-tag ${confirmed ? 'mint' : revoked ? 'gray' : isCheatRec ? 'orange' : 'gray'}`}>
                    {confirmed ? '已确认作弊' : revoked ? '已撤销（误报）' : isCheatRec ? '作弊嫌疑待复核' : '已警告'}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: '#5b6b82', marginTop: 5, lineHeight: 1.7 }}>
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
                      {rec.submission && rec.submission.totalScore !== null && rec.submission.totalScore !== undefined
                        ? ` · 当前得分 ${rec.submission.totalScore} 分`
                        : ''}
                    </div>
                  )}
                  {(rec.timeline || []).length > 0 && (
                    <div style={{ color: '#6b788e' }}>
                      时间线：
                      {(rec.timeline || [])
                        .map((t: any) => `${formatDateTime(t.leaveAt)} ${t.methodLabel || t.method}${t.offline ? '（离线补报）' : ''}`)
                        .join('；')}
                    </div>
                  )}
                  {rec.review && rec.review.byName && (
                    <div style={{ color: '#6b788e' }}>
                      复核：{rec.review.byName} · {confirmed ? '确认作弊' : '撤销误报'}
                      {rec.review.note ? `（${rec.review.note}）` : ''}
                    </div>
                  )}
                </div>
                {isCheatRec && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                    {!confirmed && !revoked && (
                      <button
                        type="button"
                        className="kb-pill-btn pri"
                        disabled={reviewBusy === rec.attemptId}
                        onClick={() => reviewRecord(rec, 'confirm_cheat')}
                      >
                        <CheckCircleOutlined />
                        <span>确认作弊</span>
                      </button>
                    )}
                    {!revoked && (
                      <button
                        type="button"
                        className="kb-pill-btn gray"
                        disabled={reviewBusy === rec.attemptId}
                        onClick={() => reviewRecord(rec, 'dismiss')}
                      >
                        <CloseCircleOutlined />
                        <span>撤销误报</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* 异常类型分布 */}
      {(t.byType || []).length > 0 && (
        <div className="m-card">
          <div className="m-card-title">异常类型分布</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
            {t.byType.map((b: any) => (
              <div
                key={b.type}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: '#f5f8ff'
                }}
              >
                <span style={{ fontSize: 12.5, color: '#4b5563', fontWeight: 600 }}>{b.label}</span>
                <b style={{ fontSize: 15, color: '#1677ff' }}>{b.count} 例</b>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 状态筛选 */}
      <div className="m-chips" style={{ marginTop: 10 }}>
        {(
          [
            ['all', `全部 ${all.length}`],
            ['pending_confirm', `待确认 ${s.pendingConfirm || 0}`],
            ['sent_to_teacher', `已推教师 ${s.sentToTeacher || 0}`],
            ['dismissed', `已忽略 ${s.dismissed || 0}`]
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${statusFilter === k ? ' on' : ''}`} onClick={() => setStatusFilter(k)}>
            {label}
          </button>
        ))}
      </div>

      {/* 精简异常卡片（点击查看完整证据与流程线） */}
      {items.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 16px' }}>
          <PageEmpty description="当前考试与状态下暂无异常记录" />
        </div>
      ) : (
        items.map((it) => {
          const isPending = it.status === 'pending_confirm';
          return (
            <article
              key={it.id}
              className="kb-exam-item"
              style={{ cursor: 'pointer' }}
              onClick={() => {
                setDetail(it);
                setFeedbackNote(String(it.feedbackNote || ''));
              }}
            >
              <div className="kb-exam-top">
                <span className={`kb-tag ${it.riskLevel === 'high' ? 'red' : 'orange'}`}>
                  <AlertFilled style={{ marginRight: 3 }} />
                  {it.riskLevel === 'high' ? '高风险' : '中风险'}
                </span>
                <h4 className="kb-exam-title">
                  {it.studentName}（{it.studentNo}）
                </h4>
                <span className={`kb-tag ${isPending ? 'orange' : it.status === 'sent_to_teacher' ? 'mint' : 'gray'}`}>
                  {isPending ? '待确认' : it.status === 'sent_to_teacher' ? '已推教师' : '已忽略'}
                </span>
              </div>
              <div className="kb-exam-meta">
                <span>{it.examTitle}</span>
                <span>{(it.flags || []).map((f: any) => f.label).join(' · ')}</span>
              </div>
              <div className="kb-exam-foot">
                <span className="kb-exam-time">{it.teacherName || '陈立群'}</span>
                <span style={{ fontSize: 12, color: '#1677ff', fontWeight: 700 }}>详情 ›</span>
              </div>
            </article>
          );
        })
      )}

      {/* 异常详情与科学流程线抽屉 */}
      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        placement="bottom"
        height="82vh"
        title={detail ? `${detail.studentName} · 异常行为核实` : ''}
        styles={{ body: { padding: '14px 16px 24px', background: '#f5f7fa' } }}
      >
        {detail && (
          <>
            <div className="m-card">
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>AI 异常行为证据</div>
              <div style={{ background: '#fef2f2', borderRadius: 10, padding: '10px 12px', fontSize: 13, lineHeight: 1.6, color: '#7f1d1d' }}>
                {detail.aiSummary}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                {(detail.flags || []).map((f: any) => (
                  <span key={f.code} className="kb-tag red">
                    {f.label}：{f.detail}
                  </span>
                ))}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginTop: 10, textAlign: 'center' }}>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#1677ff' }}>{detail.metrics?.durationSec}秒</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>作答用时</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#ef4444' }}>{detail.metrics?.switchCount}次</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>切屏次数</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#f97316' }}>{Math.round((detail.metrics?.sameOptionRatio || 0) * 100)}%</b>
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
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: step.done ? '#111827' : '#8c98ad' }}>{step.step}</div>
                      <div style={{ fontSize: 12, color: '#6b788e', marginTop: 2 }}>{step.desc}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {detail.status !== 'dismissed' && (
              <div className="m-card">
                <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>
                  {detail.status === 'sent_to_teacher' ? '补充反馈给教师（实时推送）' : '反馈给教师的处理意见（选填，随通知实时推送）'}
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
                )}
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
          </>
        )}
      </Drawer>
    </>
  );
}
