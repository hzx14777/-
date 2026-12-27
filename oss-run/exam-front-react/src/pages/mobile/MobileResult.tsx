/**
 * 移动端成绩单
 *
 * 信息顺序与 PC 一致：先结论（总分环 + 判定 + 两个达标徽章），再证据（知识点组、逐题回顾）。
 * 移动端把「逐题回顾」做成折叠项，默认只展开错题，避免一屏刷不完。
 */
import { useEffect, useState } from 'react';
import { Button, Tag } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, DownOutlined, LeftOutlined, UpOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { useSyncRefresh } from '../../contexts/sync';
import { formatAnswer, formatDateTime, formatPercent, formatScore, formatSeconds } from '../../utils/format';
import { dict } from '../../constants/dictionary';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import { AiGradingPanel } from '../../components';

export default function MobileResult() {
  const { user } = useSession();
  const isTeacher = (user?.roles || []).includes('teacher');
  const { attemptId } = useParams();
  const [d, setD] = useState<any>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [onlyWrong, setOnlyWrong] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const nav = useNavigate();

  useEffect(() => {
    if (!attemptId) return;
    let alive = true;
    setLoadState('loading');
    /* 成绩单只读取服务端权威结果，不再从旧 V2 演示报告接口取数 */
    endpoints
      .attemptResult(attemptId)
      .then((r) => {
        if (!alive) return;
        setD(r);
        setLoadState('ok');
      })
      .catch(() => {
        if (alive) setLoadState('error');
      });
    return () => {
      alive = false;
    };
  }, [attemptId, reloadKey]);

  /* 服务端实时同步：AI 评分完成 / 阅卷确认 / 交卷 → 成绩单自动刷新（轮询仍保留作兜底） */
  useSyncRefresh(['exam.graded', 'exam.ai_scored', 'exam.submitted'], () => setReloadKey((k) => k + 1));

  /* 答案未开放时，在考试结束时间到达后自动刷新成绩页，放开标准答案与解析 */
  useEffect(() => {
    if (!d || !d.answersLocked) return;
    const releaseAt = d.answerReleaseAt || d.endAt;
    if (!releaseAt) return;
    const endMs = new Date(releaseAt).getTime();
    if (!Number.isFinite(endMs)) return;
    const delay = endMs - Date.now() + 500;
    if (delay <= 0) {
      setReloadKey((k) => k + 1);
      return;
    }
    const timer = window.setTimeout(() => setReloadKey((k) => k + 1), Math.min(delay, 2147483000));
    return () => window.clearTimeout(timer);
  }, [d, reloadKey]);

  /* AI 评分期间快速轮询，评分完成自动生成最终成绩后停止刷新 */
  useEffect(() => {
    if (!attemptId || !d || loadState !== 'ok' || d.status === 'graded') return;    const aiActive = d.aiGrading && (d.aiGrading.status === 'pending' || d.aiGrading.status === 'grading');
    const timer = setTimeout(async () => {
      try {
        const r = await endpoints.attemptResult(attemptId);
        if (r) setD(r);
      } catch {
        /* 静默，下一次渲染继续 */
      }
    }, aiActive ? 2000 : 5000);
    return () => clearTimeout(timer);
  }, [attemptId, d, loadState]);

  if (!d) {
    if (loadState === 'error') {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="成绩单加载失败"
            description="可能网络不稳定或答卷暂不可访问，请稍后重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载成绩单…" minHeight={280} />;
  }

  /* 汇总/通过结论/提示文案全部使用服务端 report，客户端不再本地算分或判定 */
  const report = d.report || {};
  const graded = d.status === 'graded';
  const passed = report.passed === true;
  const groups: any[] = d.groups || [];
  const fullScore = Number(report.fullScore ?? d.fullScore ?? 0);
  const notPassed = Number(report.notPassedGroupCount ?? 0);
  const wrongCount = Number(report.wrongCount ?? 0);
  const pct = Number(report.scorePercent ?? 0);
  const ringColor = passed ? '#0F9D76' : graded ? '#C2761B' : '#C7D2E2';
  /* 评分阶段：已交卷 → AI 评分中 → 生成最终成绩（仅未出最终成绩时展示） */
  const aiStatus = d.aiGrading?.status || 'none';
  const aiActive = aiStatus === 'pending' || aiStatus === 'grading';
  const aiDone = ['done', 'partial', 'failed'].includes(aiStatus);
  const stageSteps = [
    { label: '已交卷', cls: 'done' },
    { label: 'AI 评分中', cls: aiActive ? 'cur' : aiDone ? 'done' : '' },
    { label: '生成成绩', cls: aiActive ? '' : 'cur' }
  ];
  const details = (d.details || []).filter((x: any) => (onlyWrong ? x.wrong === true : true));

  const verdict = report.verdict || '';
  const verdictTip = report.verdictTip || '';

  const toggle = (qid: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(qid)) next.delete(qid);
      else next.add(qid);
      return next;
    });
  };

  return (
    <>
      {!graded && (
        <div className="m-card m-stage-card">
          <div className="m-stage-steps" role="list" aria-label="评分进度">
            {stageSteps.map((st) => (
              <div key={st.label} className={`m-stage-step${st.cls ? ` ${st.cls}` : ''}`} role="listitem">
                <i aria-hidden="true" />
                {st.label}
              </div>
            ))}
          </div>
          <p>
            {verdictTip || '答卷已提交，正在等待评分结果。'}
            <br />
            可先离开本页，成绩出来后会更新在「历史评分报告」里。
          </p>
        </div>
      )}

      {d.proctor && d.proctor.cheatTriggered && (
        <div
          className="m-card"
          style={{
            borderColor: d.proctor.pendingReview ? '#ffccc7' : '#d9f2ea',
            background: d.proctor.pendingReview ? '#fff2f0' : '#f2fbf8'
          }}
        >
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.8, color: d.proctor.pendingReview ? '#a8071a' : '#0f7b5c' }}>
            {d.proctor.pendingReview
              ? (d.proctor.autoSubmitted
                ? `防作弊提示：作答期间 ${d.proctor.effectiveLeaveCount} 次离开考试页面，已立即自动交卷并锁定作答，已答内容已保留，成绩待教师复核。`
                : `防作弊提示：作答期间 ${d.proctor.effectiveLeaveCount} 次离开考试页面，已标记为作弊嫌疑，成绩待教师复核。`)
              : d.proctor.review?.status === 'confirmed_cheat'
                ? `防作弊提示：页面切换作弊嫌疑已由教师确认（累计离开 ${d.proctor.effectiveLeaveCount} 次）。`
                : '防作弊提示：页面切换告警已由管理员核实撤销（误报），不影响成绩。'}
          </p>
        </div>
      )}

      {!graded && !d.answersLocked && <AiGradingPanel attempt={d} mobile />}

      <div className="m-card">
        <div className="m-score">
          <div className="m-score-ring" style={{ ['--m-p' as any]: pct, ['--m-ring' as any]: graded ? ringColor : '#C7D2E2' }}>
            <b style={{ color: graded ? '#111827' : '#A3B0C2' }}>{graded ? formatScore(d.totalScore) : '—'}</b>
            <i>总分 {formatScore(fullScore)}</i>
          </div>
          <div className="m-verdict">
            <h2 style={{ color: graded ? '#111827' : '#7b8799' }}>
              {graded ? (
                passed ? (
                  <CheckCircleFilled style={{ color: '#0F9D76', marginRight: 6 }} />
                ) : (
                  <CloseCircleFilled style={{ color: '#C2761B', marginRight: 6 }} />
                )
              ) : null}
              {verdict}
            </h2>
            <p>{verdictTip}</p>
            <div className="m-badges">
              <span className={`m-badge ${graded && d.totalPassed ? 'ok' : graded ? 'bad' : ''}`}>
                总分 {formatScore(d.totalScore)}/{formatScore(d.passLine)}
              </span>
              <span className={`m-badge ${!graded ? '' : notPassed === 0 ? 'ok' : 'bad'}`}>
                知识点组 {groups.filter((g) => g.passed).length}/{groups.length}
              </span>
              {d.level === 'excellent' && <span className="m-badge gold">优秀</span>}
            </div>
          </div>
        </div>
        <p className="m-hint" style={{ margin: '10px 0 0' }}>
          {d.examTitle}
          {graded && d.submittedAt ? ` · 提交于 ${formatDateTime(d.submittedAt)}` : ''}
        </p>

        {d.rank != null && (
          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 12,
              background: '#f5f8ff',
              border: '1px solid #e1ecff',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap'
            }}
          >
            <div>
              <div style={{ fontSize: 12, color: '#64748b' }}>我的排名</div>
              <div style={{ fontSize: 16, fontWeight: 800, color: '#111827', marginTop: 2 }}>
                第 {d.rank} 名 · {formatScore(d.totalScore)} 分
              </div>
            </div>
            <div style={{ fontSize: 12, color: '#475569', textAlign: 'right' }}>
              {d.durationSec ? `用时 ${formatSeconds(d.durationSec)}` : ''}
              {d.durationSec && d.beatPercent != null ? ' · ' : ''}
              {d.beatPercent != null ? `超过全班 ${d.beatPercent}% 同学` : ''}
            </div>
          </div>
        )}
      </div>

      {groups.length > 0 && (
        <div className="m-card">
          <div className="m-card-title">
            知识点组达标
            <span className="m-sub">{notPassed === 0 ? '全部达标' : `未达标 ${notPassed} 组`}</span>
          </div>
          {groups.map((g) => {
            const rate = Math.round(Number(g.rate) * 100);
            const th = Math.round(Number(g.threshold) * 100);
            return (
              <div className="m-kp-row" key={g.id}>
                <div className="m-kp-head">
                  {g.passed ? <CheckCircleFilled style={{ color: '#0F9D76' }} /> : <CloseCircleFilled style={{ color: '#D4380D' }} />}
                  <b>{g.name}</b>
                  <span className="m-badge" style={{ background: 'transparent', padding: 0, color: g.passed ? '#0F9D76' : '#C2761B' }}>
                    {rate}% / ≥{th}%
                  </span>
                </div>
                <div className="m-bar" style={{ ['--m-bar-c' as any]: g.passed ? '#0F9D76' : '#C2761B' }}>
                  <i style={{ width: `${Math.min(100, rate)}%` }} />
                </div>
                <div className="m-hint" style={{ marginTop: 4 }}>
                  达标线在 {th}% 处（{formatPercent(g.threshold)}）
                </div>
              </div>
            );
          })}
        </div>
      )}

      {graded && !d.answersLocked && <AiGradingPanel attempt={d} mobile />}

      <div className="m-card">
        <div className="m-card-title">
          逐题回顾
          <span className="m-sub">{d.answersLocked ? '暂未开放' : `${details.length} 题`}</span>
        </div>
        {d.answersLocked ? (
          <p className="m-hint" style={{ margin: 0, lineHeight: 1.8 }}>
            交卷后可立即查看分数，标准答案与解析将于本场考试结束
            {d.answerReleaseAt || d.endAt ? `（${formatDateTime(d.answerReleaseAt || d.endAt)}）` : ''}
            后自动开放，到点本页会自动刷新。
          </p>
        ) : (
          <>
            <div className="m-chips" style={{ margin: '2px 0 6px' }}>
              <button type="button" className={`m-chip${!onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(false)}>
                全部
              </button>
              <button type="button" className={`m-chip${onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(true)}>
                只看错题 {wrongCount}
              </button>
            </div>
            {details.length === 0 ? (
          <p className="m-hint" style={{ margin: 0 }}>
            本次没有错题，全部答对。
          </p>
        ) : (
          details.map((x: any, i: number) => {
            const full = x.wrong === false;
            const expanded = open.has(x.qid);
            return (
              <div className="m-q-item" key={x.qid}>
                <div
                  className="m-q-top"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggle(x.qid)}
                  onKeyDown={(e) => e.key === 'Enter' && toggle(x.qid)}
                  style={{ cursor: 'pointer' }}
                >
                  <span className="idx">{String(i + 1).padStart(2, '0')}</span>
                  <div className="m-q-stem">
                    {x.stem}
                    <div style={{ marginTop: 5, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Tag color="blue" style={{ margin: 0, fontSize: 12 }}>
                        {dict('questionType', x.type).label}
                      </Tag>
                      {x.groupName && <span className="m-badge gold">{x.groupName}</span>}
                      <span className={`m-badge ${full ? 'ok' : Number(x.awarded) <= 0 ? 'bad' : 'warn'}`}>
                        得分 {formatScore(x.awarded)} / {formatScore(x.score)}
                      </span>
                    </div>
                    <div className="m-q-ans">
                      <span className={full ? 'ok' : 'bad'}>
                        我的答案 <b>{formatAnswer(x.myAnswer, x.type) || '未作答'}</b>
                      </span>
                      <span>
                        正确答案 <b>{formatAnswer(x.answer, x.type)}</b>
                      </span>
                    </div>
                  </div>
                  <span style={{ color: '#c3cede', fontSize: 12, paddingTop: 2 }}>{expanded ? <UpOutlined /> : <DownOutlined />}</span>
                </div>

                {expanded && (
                  <>
                    {(x.options || []).length > 0 && (
                      <div className="m-options">
                        {(x.options || []).map((o: any) => {
                          const isRight = String(x.answer || '').includes(o.id);
                          const isMine = String(x.myAnswer || '').includes(o.id);
                          return (
                            <div key={o.id} className={`opt${isRight ? ' hit' : isMine ? ' miss' : ''}`}>
                              <b>{o.id}.</b>
                              <span>{o.content}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="m-analysis">
                      <b style={{ color: '#415066' }}>解析：</b>
                      {x.analysis || '该题暂未录入解析，可联系任课教师补充。'}
                    </div>
                    {x.ai && (
                      <p className="m-hint" style={{ margin: '6px 0 0' }}>
                        AI 评分 {formatScore(x.ai.score ?? x.awarded)} 分
                      </p>
                    )}
                  </>
                )}
              </div>
            );
          })
            )}
          </>
        )}
      </div>

      <div style={{ height: 8 }} />

      <Button block size="large" icon={<LeftOutlined />} onClick={() => nav(isTeacher ? '/manage' : '/reports')}>
        {isTeacher ? '返回考试管理' : '返回历史评分报告'}
      </Button>
    </>
  );
}
