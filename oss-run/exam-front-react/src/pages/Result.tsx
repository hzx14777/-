/**
 * 成绩单：先给结论（是否达标、差在哪），再给证据（知识点组、逐题解析）
 * 状态/分数/时间/作答内容统一走公共组件与格式化方法（§5.1）
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button, Tag, Typography } from 'antd';
import {
  ArrowRightOutlined,
  BookOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  DownOutlined,
  InfoCircleOutlined,
  LockOutlined,
  ReloadOutlined
} from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../api';
import { panelIn } from '../utils/motion';
import { formatDateTime, formatPercent, formatScore, formatAnswer } from '../utils/format';
import { dict } from '../constants/dictionary';
import { PageContainer, PageLoading, Section } from '../components';

/** 秒 → `HH:mm:ss`（跨天带天数）；仅做数字拼接，不参与服务端时间推断 */
function countdownText(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const clock = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  return d > 0 ? `${d} 天 ${clock}` : clock;
}

/** 题号：从 qid 里取末两位数字，取不到时回退序号 */
function qNo(qid: unknown, no?: number): string {
  const digits = String(qid ?? '').replace(/\D/g, '').slice(-2);
  if (digits) return `Q${digits}`;
  return no ? `Q${String(no).padStart(2, '0')}` : 'Q—';
}

export default function Result() {
  const { attemptId } = useParams();
  const [d, setD] = useState<any>(null);
  const [onlyWrong, setOnlyWrong] = useState(false);
  const nav = useNavigate();
  const ringRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!attemptId) return;
    const load = () => endpoints.attemptResult(attemptId).then(setD).catch(() => {});
    load();
    // 待阅卷状态每 5s 轮询，成绩生效后停止
    const t = setInterval(async () => {
      try {
        const r = await endpoints.attemptResult(attemptId);
        setD(r);
        if (r.status === 'graded') clearInterval(t);
      } catch {
        /* 轮询错误静默，避免打断用户阅读 */
      }
    }, 5000);
    return () => clearInterval(t);
  }, [attemptId]);

  useEffect(() => {
    if (d?.status === 'graded') panelIn(ringRef.current);
  }, [d?.status]);

  const fullScore = useMemo(
    () => (d?.details || []).reduce((s: number, x: any) => s + Number(x.score || 0), 0) || 100,
    [d]
  );

  /* ---- 成绩待发布：本地倒计时只递减服务端给的秒数，归零后重新拉取一次 ---- */
  const [left, setLeft] = useState<number | null>(null);
  /* 只有拿到正的待发布秒数才允许「归零后刷新」，避免字段缺失时反复刷新 */
  const countdownStarted = useRef(false);
  useEffect(() => {
    if (!d || d.scoreVisible !== false) {
      countdownStarted.current = false;
      setLeft(null);
      return;
    }
    const sec = Number(d.secondsToPublish || 0);
    countdownStarted.current = sec > 0;
    setLeft(sec);
  }, [d?.secondsToPublish, d?.scoreVisible]);

  useEffect(() => {
    if (left === null) return;
    if (left <= 0) {
      if (!countdownStarted.current) return;
      countdownStarted.current = false;
      /* 归零后重新加载：服务端懒触发发布，重新请求即返回已发布结果 */
      const t = setTimeout(() => window.location.reload(), 1500);
      return () => clearTimeout(t);
    }
    const t = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);

  /* ---- 标准答案：仅成绩可见时拉取，失败静默降级（不显示该区块） ---- */
  const [sa, setSa] = useState<any>(null);
  useEffect(() => {
    if (!d || d.scoreVisible === false || !d.examId) return;
    endpoints.standardAnswers(d.examId).then(setSa).catch(() => setSa(null));
  }, [d?.examId, d?.scoreVisible]);

  if (!d) return <PageLoading tip="正在加载成绩单…" minHeight={320} />;

  /* ---------- 成绩未发布：锁定卡（不出现任何分数、百分比、达标徽标） ---------- */
  if (d.scoreVisible === false) {
    const publishAt = d.publishAt || d.scoresPublishedAt;
    return (
      <PageContainer
        title={`成绩单 · ${d.examTitle}`}
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
            提交于 {formatDateTime(d.submittedAt)}
          </Typography.Text>
        }
      >
        <div className="yj-section" style={{ textAlign: 'center', padding: '26px 20px 22px' }}>
          <LockOutlined style={{ fontSize: 24, color: '#C89B3C' }} />
          <div style={{ fontSize: 17, fontWeight: 600, margin: '10px 0 6px', color: '#16202E' }}>
            成绩与标准答案待发布
          </div>
          <div style={{ fontSize: 12.5, color: '#6B7A90', lineHeight: 1.7 }}>
            本场考试于 {formatDateTime(publishAt)} 统一结束，届时自动发布成绩与标准答案
          </div>
          <div
            className="num"
            style={{ fontSize: 38, fontWeight: 700, letterSpacing: 1.5, color: '#1657D6', lineHeight: 1.15, marginTop: 12 }}
          >
            {left === null ? '--:--:--' : countdownText(left)}
          </div>
          <div style={{ fontSize: 11, color: '#8A97A8', marginTop: 4 }}>距成绩发布</div>
        </div>

        <Section title="先回顾我的作答" extra={<span className="yj-soft-note">成绩发布前仅可回看自己的作答</span>}>
          {(d.details || []).length === 0 ? (
            <Typography.Text type="secondary">本次没有作答记录。</Typography.Text>
          ) : (
            (d.details || []).map((x: any) => (
              <div className="yj-rv-item" key={x.qid}>
                <div className="yj-rv-top">
                  <span className="yj-rv-no num">{qNo(x.qid)}</span>
                  <Tag color="blue" style={{ margin: 0 }}>{dict('questionType', x.type).label}</Tag>
                  <span className="yj-rv-stem" title={x.stem}>{x.stem}</span>
                </div>
                <div className="yj-rv-ans">
                  <span className="a">
                    <CheckCircleFilled style={{ color: '#1657D6' }} />我的答案{' '}
                    <b>{formatAnswer(x.myAnswer, x.type) || '未作答'}</b>
                  </span>
                </div>
              </div>
            ))
          )}
          <div style={{ borderTop: '1px solid #F2F5FA', marginTop: 10, paddingTop: 9, fontSize: 11, color: '#8A97A8' }}>
            成绩与标准答案将在统一结束时间后自动发布，发布后本页自动刷新
          </div>
        </Section>
      </PageContainer>
    );
  }

  const graded = d.status === 'graded';
  const pass = graded && d.dualPass;
  const groups = d.groups || [];
  const notPassed = groups.filter((g: any) => !g.passed).length;
  const wrongCount = (d.details || []).filter((x: any) => Number(x.awarded) < Number(x.score)).length;
  const pct = Math.min(100, Math.round(((d.totalScore || 0) / fullScore) * 100));
  const ringColor = pass ? '#0F9D76' : graded ? '#C2761B' : '#C7D2E2';
  const details = (d.details || []).filter((x: any) => (onlyWrong ? Number(x.awarded) < Number(x.score) : true));

  const verdict = !graded ? '待教师确认' : pass ? '双达标通过' : '未达到双达标';
  const verdictTip = !graded
    ? '简答题已完成 AI 初评，教师确认后成绩生效，页面会自动刷新。'
    : pass
      ? d.admission?.status === 'active'
        ? '已获得项目准入资格，可在实训工坊兑换对应项目。'
        : '总分与知识点组均达标，准入资格已记录。'
      : notPassed > 0
        ? `距准入还差 ${notPassed} 个知识点组，系统按双达标规则判定本次未通过，可再次作答。`
        : d.failReason || '总分未达及格线，可再次作答。';

  return (
    <PageContainer
      title={`成绩单 · ${d.examTitle}`}
      extra={
        graded && (
          <Typography.Text type="secondary" style={{ fontSize: 11.5 }}>
            提交于 {formatDateTime(d.submittedAt)}
          </Typography.Text>
        )
      }
    >
      {!graded && (
        <Section style={{ borderColor: '#f5e0bb', background: '#fdf6ec', padding: '11px 16px' }}>
          <Typography.Text style={{ color: '#a25c0d', fontSize: 12.5 }}>
            简答题已完成 AI 初评，待教师确认后成绩生效，页面将自动刷新。
          </Typography.Text>
        </Section>
      )}

      {/* ---------- 结论区 ---------- */}
      <div className="yj-section yj-result-hero">
        <div className="yj-rh-left" ref={ringRef}>
          <div className="yj-ring" style={{ ['--p' as any]: pct, ['--rj' as any]: ringColor, width: 104, height: 104 }}>
            <span style={{ fontSize: 26, color: graded ? ringColor : '#A3B0C2', lineHeight: 1.1, textAlign: 'center' }}>
              {graded ? formatScore(d.totalScore) : '—'}
              <i style={{ display: 'block', fontSize: 10, fontStyle: 'normal', color: '#8A97A8', fontWeight: 500, marginTop: 2 }}>
                总分 {formatScore(fullScore)}
              </i>
            </span>
          </div>
          <div style={{ minWidth: 0 }}>
            <div className={`yj-verdict ${!graded ? 'wait' : pass ? 'ok' : 'bad'}`}>
              {graded ? pass ? <CheckCircleFilled /> : <CloseCircleFilled /> : <InfoCircleOutlined />}
              {verdict}
              {graded && d.level === 'excellent' && <span className="yj-badge gold">优秀</span>}
            </div>
            <div style={{ fontSize: 12.5, color: '#6B7A90', marginTop: 7, lineHeight: 1.7, maxWidth: 430 }}>{verdictTip}</div>
            <div style={{ display: 'flex', gap: 7, marginTop: 10, flexWrap: 'wrap' }}>
              <span className={`yj-badge ${graded && d.totalPassed ? 'ok' : graded ? 'bad' : ''}`}>
                总分达标 {formatScore(d.totalScore)} / {formatScore(d.passLine)}
              </span>
              <span className={`yj-badge ${!graded ? '' : notPassed === 0 ? 'ok' : 'bad'}`}>
                知识点组达标 {groups.filter((g: any) => g.passed).length} / {groups.length}
              </span>
              {d.admission?.status === 'active' && <span className="yj-badge gold">准入资格有效</span>}
            </div>
          </div>
        </div>

        <div className="yj-rh-right">
          <div className="yj-rh-stats">
            <div className="yj-rh-stat">
              <span>客观题</span>
              <b>{formatScore(d.objectiveScore)}</b>
            </div>
            <div className="yj-rh-stat">
              <span>简答题</span>
              <b>{formatScore(d.essayScore)}</b>
            </div>
            <div className="yj-rh-stat">
              <span>得分率</span>
              <b>{formatPercent(pct / 100)}</b>
            </div>
            <div className="yj-rh-stat">
              <span>错题</span>
              <b style={{ color: wrongCount > 0 ? '#C2761B' : undefined }}>{wrongCount}</b>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            <Button icon={<BookOutlined />} onClick={() => nav('/wrong')}>错题本</Button>
            <Button icon={<ArrowRightOutlined />} onClick={() => nav(`/exam/${d.examId}`)}>返回考试</Button>
            <Button type="primary" icon={<ReloadOutlined />} onClick={() => nav(`/exam/${d.examId}`)}>
              再考一次
            </Button>
          </div>
        </div>
      </div>

      {/* ---------- 知识点组 ---------- */}
      {graded && groups.length > 0 && (
        <Section title="知识点组得分" extra={<span className="yj-soft-note">虚线为达标线，未达标项需重点补强</span>}>
          {groups.map((g: any) => {
            const rate = Math.round(g.rate * 100);
            const th = Math.round(g.threshold * 100);
            return (
              <div className="yj-group-row" key={g.id}>
                <div className="yj-group-name">
                  {g.passed ? (
                    <CheckCircleFilled style={{ color: '#0F9D76', fontSize: 13 }} />
                  ) : (
                    <CloseCircleFilled style={{ color: '#D4380D', fontSize: 13 }} />
                  )}
                  {g.name}
                </div>
                <div className="yj-group-track">
                  <div
                    className="yj-group-fill"
                    style={{ width: `${Math.min(100, rate)}%`, background: g.passed ? '#0F9D76' : '#C2761B' }}
                  />
                  <div className="yj-group-threshold" style={{ left: `${th}%` }} />
                </div>
                <div className="yj-group-val">
                  <b>{rate}%</b> / ≥{th}%
                  <span className={g.passed ? 'yj-pass' : 'yj-fail'} style={{ marginLeft: 6, fontSize: 11.5 }}>
                    {g.passed ? '达标' : '未达标'}
                  </span>
                </div>
              </div>
            );
          })}
        </Section>
      )}

      {/* ---------- 逐题回顾 ---------- */}
      <Section
        title={`逐题回顾 · ${details.length} 题`}
        extra={
          <div style={{ display: 'flex', gap: 6 }}>
            <div className={`yj-chip${!onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(false)}>全部</div>
            <div className={`yj-chip${onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(true)}>只看错题 {wrongCount}</div>
          </div>
        }
      >
        {d.answersLocked ? (
          <Typography.Text type="secondary">本卷设置为成绩生效后可见解析，请稍后回来查看。</Typography.Text>
        ) : details.length === 0 ? (
          <div style={{ padding: '18px 0', textAlign: 'center', fontSize: 12.5, color: '#8A97A8' }}>
            本次没有错题，全部答对。
          </div>
        ) : (
          <div>
            {details.map((x: any) => {
              const full = Number(x.awarded) >= Number(x.score);
              const zero = Number(x.awarded) <= 0;
              return (
                <div className="yj-rv-item" key={x.qid}>
                  <div className="yj-rv-top">
                    <span className="yj-rv-no num">Q{String(x.qid).replace(/\D/g, '').slice(-2) || ''}</span>
                    <Tag color="blue" style={{ margin: 0 }}>{dict('questionType', x.type).label}</Tag>
                    {x.groupName && <span className="yj-badge gold">{x.groupName}</span>}
                    <span className="yj-rv-stem" title={x.stem}>{x.stem}</span>
                    <span className={`yj-badge ${full ? 'ok' : zero ? 'bad' : 'warn'}`} style={{ flex: 'none' }}>
                      得分 {formatScore(x.awarded)} / {formatScore(x.score)}
                    </span>
                  </div>

                  <div className="yj-rv-ans">
                    <span className={`a ${full ? 'good' : 'bad'}`}>
                      {full ? <CheckCircleFilled /> : <CloseCircleFilled />}我的答案 <b>{formatAnswer(x.myAnswer, x.type) || '未作答'}</b>
                    </span>
                    <span className="a">
                      <CheckCircleFilled style={{ color: '#0F9D76' }} />正确答案 <b>{formatAnswer(x.answer, x.type)}</b>
                    </span>
                    {x.ai && (
                      <span className="a" style={{ marginLeft: 'auto' }}>
                        AI 初评 {formatScore(x.ai.score ?? x.awarded)} 分 · 置信度 {formatPercent(x.ai.confidence)}
                      </span>
                    )}
                  </div>

                  {x.analysis && (
                    <div className="yj-rv-exp">
                      <b style={{ color: '#415066' }}>解析：</b>
                      {x.analysis}
                    </div>
                  )}
                  {x.review?.comment && (
                    <div className="yj-rv-exp">
                      <b style={{ color: '#415066' }}>教师评语：</b>
                      {x.review.comment}
                    </div>
                  )}
                </div>
              );
            })}
            {onlyWrong && wrongCount === 0 && (
              <div style={{ padding: '16px 0', textAlign: 'center', fontSize: 12.5, color: '#8A97A8' }}>
                本次全部答对，没有错题。
              </div>
            )}
          </div>
        )}
        <div style={{ borderTop: '1px solid #F2F5FA', marginTop: 10, paddingTop: 9, fontSize: 11, color: '#8A97A8', display: 'flex', alignItems: 'center', gap: 5 }}>
          <DownOutlined style={{ fontSize: 10 }} /> 成绩与标准答案在统一结束时间后自动发布；答案由 AI 依据试卷内容生成、教师复核后生效，若有异议请联系任课教师
        </div>
      </Section>

      {/* ---------- 标准答案与解析（成绩发布后开放；加载失败静默不展示） ---------- */}
      {sa && (sa.items || []).length > 0 && (
        <Section
          title="标准答案与解析"
          extra={
            <span className="yj-soft-note">
              {sa.source === 'bank' ? '来源：题库' : sa.source === 'ai' ? '来源：AI 生成' : '来源：题库 + AI'}
              {sa.generatedAt ? ` · 生成于 ${formatDateTime(sa.generatedAt)}` : ''}
            </span>
          }
        >
          {(sa.items || []).map((it: any) => (
            <div className="yj-rv-item" key={it.qid || it.no}>
              <div className="yj-rv-top">
                <span className="yj-rv-no num">{String(it.no ?? '').padStart(2, '0')}</span>
                <Tag color="blue" style={{ margin: 0 }}>{dict('questionType', it.type).label}</Tag>
                {it.groupName && <span className="yj-badge gold">{it.groupName}</span>}
                <span className="yj-rv-stem" title={it.stem}>{it.stem}</span>
                {it.answerSource === 'ai' ? (
                  <span className="yj-badge" style={{ flex: 'none' }}>AI 生成</span>
                ) : it.answerSource === 'bank' ? (
                  <span className="yj-badge pri" style={{ flex: 'none' }}>题库标准答案</span>
                ) : null}
                {it.needsReview && <span className="yj-badge gold" style={{ flex: 'none' }}>待教师复核</span>}
              </div>
              <div className="yj-rv-ans">
                <span className="a">
                  <CheckCircleFilled style={{ color: '#0F9D76' }} />标准答案{' '}
                  <b>{formatAnswer(it.standardAnswer, it.type) || '见解析'}</b>
                </span>
                {it.score !== undefined && it.score !== null && (
                  <span className="a" style={{ marginLeft: 'auto' }}>{formatScore(it.score)} 分</span>
                )}
              </div>
              {it.analysis && (
                <div className="yj-rv-exp">
                  <b style={{ color: '#415066' }}>解析：</b>
                  {it.analysis}
                </div>
              )}
            </div>
          ))}
          <div style={{ borderTop: '1px solid #F2F5FA', marginTop: 10, paddingTop: 9, fontSize: 11, color: '#8A97A8' }}>
            标准答案由 AI 依据试卷内容生成，教师复核后生效
          </div>
        </Section>
      )}
    </PageContainer>
  );
}
