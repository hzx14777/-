/**
 * 教师端：消息通知中心
 * 接收：管理员推送的考试异常预警（exam_anomaly）、学员错题重写逾期提醒（wrong_overdue）、
 *      系统自动检测的页面切换作弊告警（exam_cheat，来自 notice-mq，幂等去重）、
 *      系统自动检测的异常作答提醒（answer_anomaly，来自 notice-mq，含题目/答案/异常类型/触发规则明细）。
 * 页面切换作弊告警支持查看考生/考试/离开次数/两次离开时间与方式，并可"已读跟进"与"确认作弊"；
 * 异常作答提醒按答卷合并展示，逐条列出题目、答案内容、异常类型与触发规则。
 */
import { useEffect, useState } from 'react';
import { App as AntApp } from 'antd';
import {
  AlertFilled,
  CheckCircleOutlined,
  ClockCircleFilled,
  ExclamationCircleFilled
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSync, useSyncRefresh } from '../../contexts/sync';
import { formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';

type NoticeFilter = 'all' | 'answer_anomaly' | 'exam_cheat' | 'exam_anomaly' | 'wrong_overdue';

export default function MobileTeacherNotices() {
  const { message } = AntApp.useApp();
  const [data, setData] = useState<any>(null);
  const [filter, setFilter] = useState<NoticeFilter>('all');
  const [busyId, setBusyId] = useState('');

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

  const all: any[] = data.items || [];
  const items = filter === 'all' ? all : all.filter((x) => x.type === filter);
  const unreadCount = all.filter((x) => !x.read).length;

  const markRead = async (id: string) => {
    await endpoints.v2ReadTeacherNotice(id);
    message.success('已标记为已读跟进');
    load();
  };

  const confirmCheat = async (n: any) => {
    if (!n.attemptId) return;
    setBusyId(n.id);
    try {
      await endpoints.proctorReview(n.attemptId, { action: 'confirm_cheat' });
      if (!n.read) await endpoints.v2ReadTeacherNotice(n.id).catch(() => {});
      message.success('已确认作弊，该答卷复核状态已同步');
      load();
    } finally {
      setBusyId('');
    }
  };

  return (
    <>
      <div className="m-card" style={{ padding: '14px 15px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800, color: '#1c2434' }}>通知中心</div>
            <div style={{ fontSize: 12, color: '#8a97ad', marginTop: 2 }}>
              汇总作弊告警、异常考试预警与错题逾期提醒，点击即可标记跟进
            </div>
          </div>
          <span className={`kb-tag ${unreadCount > 0 ? 'red' : 'mint'}`}>
            {unreadCount > 0 ? `${unreadCount} 条未读` : '全部已读'}
          </span>
        </div>
      </div>

      <div className="m-chips" style={{ marginTop: 12 }}>
        {(
          [
            ['all', `全部 ${all.length}`],
            ['answer_anomaly', '异常作答提醒'],
            ['exam_cheat', '考试作弊告警'],
            ['exam_anomaly', '考试异常预警'],
            ['wrong_overdue', '错题重写逾期']
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>
            {label}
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
          const tagColor = isCheat || isAnswerAnomaly ? 'red' : isAnomaly ? 'red' : 'orange';
          return (
            <article
              key={n.id}
              className="kb-exam-item"
              style={{
                cursor: 'default',
                borderColor: n.read ? '#edf1f8' : isCheat ? '#ffa39e' : isAnswerAnomaly ? '#ffbb96' : isAnomaly ? '#ffccc7' : '#ffe58f',
                opacity: n.read ? 0.82 : 1
              }}
            >
              <div className="kb-exam-top">
                <span className={`kb-tag ${tagColor}`}>
                  {isCheat ? (
                    <ExclamationCircleFilled style={{ marginRight: 3 }} />
                  ) : isAnswerAnomaly || isAnomaly ? (
                    <AlertFilled style={{ marginRight: 3 }} />
                  ) : (
                    <ClockCircleFilled style={{ marginRight: 3 }} />
                  )}
                  {isCheat ? '考试作弊告警' : isAnswerAnomaly ? '异常作答提醒' : isAnomaly ? '考试异常预警' : '错题逾期'}
                </span>
                <h4 className="kb-exam-title">{n.title}</h4>
                {!n.read && <span className="kb-tag blue">未读</span>}
              </div>

              <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.6, color: '#3b4a62' }}>
                {n.content}
              </div>

              {isAnomaly && n.feedbackNote && (
                <div
                  style={{
                    marginTop: 8,
                    background: '#f6ffed',
                    border: '1px solid #b7eb8f',
                    borderRadius: 8,
                    padding: '8px 10px',
                    fontSize: 12.5,
                    lineHeight: 1.6,
                    color: '#237804'
                  }}
                >
                  <b>管理员反馈：</b>
                  {n.feedbackNote}
                </div>
              )}

              {isCheat && (
                <div
                  style={{
                    marginTop: 9,
                    display: 'grid',
                    gridTemplateColumns: 'repeat(2, 1fr)',
                    gap: 6,
                    background: '#fff7f7',
                    borderRadius: 10,
                    padding: '9px 11px',
                    fontSize: 12,
                    color: '#4b5563'
                  }}
                >
                  <div>考生：{n.studentName || '-'}（{n.studentNo || '-'}）</div>
                  <div>院系：{n.dept || '-'}</div>
                  <div>考试：{n.examTitle || '-'}</div>
                  <div>{n.triggerMethod === 'floating_window' ? '累计小窗' : '累计离开'}：<b style={{ color: '#cf1322' }}>{n.leaveCount || 2} 次</b></div>
                  <div>首次离开：{n.firstLeaveAt ? formatDateTime(n.firstLeaveAt) : '-'}</div>
                  <div>判定时间：{n.cheatDetectedAt ? formatDateTime(n.cheatDetectedAt) : '-'}</div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    触发方式：{n.triggerMethodLabel || n.triggerMethod || '-'} · 处置：
                    {n.autoSubmitted ? '已自动交卷并锁定作答、成绩待复核' : '作弊嫌疑、成绩待复核'}
                  </div>
                  {n.autoSubmitted && (
                    <div style={{ gridColumn: '1 / -1', color: '#a8071a', fontWeight: 600 }}>
                      自动交卷：{n.autoSubmittedAt ? formatDateTime(n.autoSubmittedAt) : '已提交'} · 作答已锁定
                      {n.totalScore !== null && n.totalScore !== undefined ? ` · 当前得分 ${n.totalScore} 分` : ''}
                    </div>
                  )}
                </div>
              )}

              {isAnswerAnomaly && (
                <div
                  style={{
                    marginTop: 9,
                    display: 'grid',
                    gridTemplateColumns: 'repeat(2, 1fr)',
                    gap: 6,
                    background: '#fffaf5',
                    borderRadius: 10,
                    padding: '9px 11px',
                    fontSize: 12,
                    color: '#4b5563'
                  }}
                >
                  <div>考生：{n.studentName || '-'}（{n.studentNo || '-'}）</div>
                  <div>院系：{n.dept || '-'}</div>
                  <div style={{ gridColumn: '1 / -1' }}>考试：{n.examTitle || '-'}</div>
                  <div>
                    异常项：<b style={{ color: '#cf1322' }}>{n.anomalyCount || answerAnomalies.length} 项</b>
                  </div>
                  <div>
                    风险等级：<b style={{ color: n.riskLevel === 'high' ? '#cf1322' : '#d46b08' }}>
                      {n.riskLevel === 'high' ? '高' : '中'}
                    </b>
                  </div>
                  {answerAnomalies.slice(0, 6).map((a: any) => (
                    <div
                      key={`${a.id || ''}-${a.questionId || ''}-${a.anomalyType || ''}`}
                      style={{
                        gridColumn: '1 / -1',
                        borderTop: '1px dashed #ffe2cc',
                        paddingTop: 6,
                        lineHeight: 1.6
                      }}
                    >
                      <div style={{ color: '#1c2434', fontWeight: 600 }}>
                        第 {a.questionNo || '-'} 题 · {a.questionTypeLabel || a.questionType || '-'} ·{' '}
                        <span style={{ color: '#cf1322' }}>{a.anomalyLabel || a.anomalyType}</span>
                        {a.occurrences > 1 ? `（触发 ${a.occurrences} 次）` : ''}
                      </div>
                      {a.questionStem && (
                        <div style={{ color: '#6b788e', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          题干：{a.questionStem}
                        </div>
                      )}
                      <div>
                        答案内容：
                        <span style={{ color: '#a8071a', wordBreak: 'break-all' }}>
                          {a.answerPreview || (Array.isArray(a.answer) ? a.answer.join(' / ') : String(a.answer ?? '（空）'))}
                        </span>
                      </div>
                      <div style={{ color: '#6b788e' }}>
                        触发规则：{a.rule?.label || a.anomalyLabel || a.ruleId || '-'}
                        {a.rule?.id ? `（${a.rule.id}）` : ''}
                        {a.rule?.threshold ? ` · 阈值 ${a.rule.threshold}` : ''}
                        {a.rule?.actual ? ` · 实际 ${a.rule.actual}` : ''}
                      </div>
                      <div style={{ color: '#8a97ad' }}>
                        作答时间：{a.answerAt ? formatDateTime(a.answerAt) : '-'}
                      </div>
                    </div>
                  ))}
                  {answerAnomalies.length > 6 && (
                    <div style={{ gridColumn: '1 / -1', color: '#8a97ad' }}>
                      其余 {answerAnomalies.length - 6} 项异常已记录，可在异常作答明细中查看
                    </div>
                  )}
                </div>
              )}

              <div className="kb-exam-meta">
                {n.studentName && <span>学员：{n.studentName}</span>}
                {n.sourceLabel && <span>来源：{n.sourceLabel}</span>}
                {isCheat && revoked && <span style={{ color: '#8c8c8c', fontWeight: 600 }}>管理员已撤销（误报）</span>}
                {isCheat && confirmed && <span style={{ color: '#0eb58d', fontWeight: 600 }}>已确认作弊</span>}
                {isCheat && !revoked && !confirmed && (
                  <span style={{ color: '#d46b08', fontWeight: 600 }}>待复核</span>
                )}
                {isCheat && n.reviewNote && <span>复核备注：{n.reviewNote}</span>}
              </div>

              <div className="kb-exam-foot">
                <span className="kb-exam-time">{formatDateTime(n.createdAt)}</span>
                <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  {isCheat && !revoked && !confirmed && (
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
                  {!n.read ? (
                    <button type="button" className="kb-pill-btn pri" onClick={() => markRead(n.id)}>
                      <CheckCircleOutlined />
                      <span>标记已跟进</span>
                    </button>
                  ) : (
                    <span style={{ fontSize: 12, color: '#0eb58d', fontWeight: 600 }}>已跟进</span>
                  )}
                </span>
              </div>
            </article>
          );
        })
      )}
    </>
  );
}
