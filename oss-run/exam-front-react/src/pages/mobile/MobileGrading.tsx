/**
 * 移动端阅卷中心
 *
 * 与 PC 版共用 /api/v1/grading/queue、/grading/:id、/grading/:id/confirm，
 * 判定口径（AI 初评 + 教师确认、确认后立即生效）完全一致。
 *
 * 版式差异：PC 是三栏工作台（队列 / 卷面 / 评分面板），窄屏无法同屏，
 * 移动端改为「队列卡列表 + 全屏评分面板」，评分面板内把
 * 「题干 → 学员作答 → AI 要点 → 给分 → 评语」按题聚合，逐题向下推进。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App as AntApp, Drawer, Input } from 'antd';
import {
  CheckCircleFilled,
  ExclamationCircleFilled,
  MinusOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  ThunderboltOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatPercent, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';

export default function MobileGrading() {
  const [queue, setQueue] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [queueError, setQueueError] = useState(false);
  const [cur, setCur] = useState<string | undefined>();
  const [open, setOpen] = useState(false);

  const [d, setD] = useState<any>(null);
  const [dLoading, setDLoading] = useState(false);
  const [dErr, setDErr] = useState('');
  const [scores, setScores] = useState<Record<string, number>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const { message: msg } = AntApp.useApp();

  const loadQueue = useCallback(() => {
    setLoaded(false);
    setQueueError(false);
    return endpoints
      .gradingQueue()
      .then((r: any) => setQueue(r || []))
      .catch(() => setQueueError(true))
      .finally(() => setLoaded(true));
  }, []);

  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  /* 服务端实时同步：学员交卷、AI 评分完成 → 阅卷队列自动刷新（新答卷实时出现） */
  useSyncRefresh(['exam.submitted', 'exam.ai_scored', 'exam.graded'], () => loadQueue(), 500);

  const loadDetail = useCallback((id: string) => {
    setD(null);
    setDErr('');
    setDLoading(true);
    endpoints
      .gradingDetail(id)
      .then((r: any) => {
        if (!r || !Array.isArray(r.items)) throw new Error('payload');
        setD(r);
        const s: Record<string, number> = {};
        (r.items || []).forEach((it: any) => {
          s[it.qid] = Number(it.awarded ?? 0);
        });
        setScores(s);
        setComments({});
      })
      .catch(() => setDErr('答卷加载失败：可能已被其他教师确认，或关联的考试数据不存在'))
      .finally(() => setDLoading(false));
  }, []);

  const openOne = (attemptId: string) => {
    setCur(attemptId);
    setOpen(true);
    loadDetail(attemptId);
  };

  const closeSheet = () => {
    setOpen(false);
    setCur(undefined);
    setD(null);
  };

  const total = useMemo(() => Object.values(scores).reduce((a, b) => a + (Number(b) || 0), 0), [scores]);
  const fullTotal = useMemo(() => (d?.items || []).reduce((a: number, it: any) => a + Number(it.score || 0), 0), [d]);
  const aiTotal = useMemo(
    () => (d?.items || []).reduce((a: number, it: any) => a + Number(it.ai?.score ?? it.awarded ?? 0), 0),
    [d]
  );

  const clamp = (v: number, max: number) => Math.max(0, Math.min(Number(max) || 0, Math.round(v * 10) / 10));
  const setScore = (qid: string, next: number, max: number) => {
    setScores((p) => ({ ...p, [qid]: clamp(next, max) }));
  };

  const fillAi = () => {
    const s: Record<string, number> = {};
    (d?.items || []).forEach((it: any) => (s[it.qid] = Number(it.ai?.score ?? it.awarded ?? 0)));
    setScores(s);
    msg.success('已填入 AI 建议分，可逐题微调');
  };

  const confirm = async () => {
    if (!cur || !d) return;
    setSaving(true);
    try {
      const items = (d.items || []).map((it: any) => ({
        qid: it.qid,
        score: scores[it.qid] ?? 0,
        comment: comments[it.qid] || ''
      }));
      const r = await endpoints.gradingConfirm(cur, items);
      msg.success(`成绩已生效：${formatScore(r.totalScore)} 分，${r.dualPass ? '双达标通过' : '未达标'}`);
      closeSheet();
      await loadQueue();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="m-gr-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>阅卷中心</h2>
          <span>AI 自动评分 · 人工兜底复核</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="刷新" onClick={loadQueue}>
          <ReloadOutlined />
        </button>
      </div>

      {loaded && queue.length > 0 && (
        <div className="m-gr-sum">
          <span className="m-badge pri">待处理 {queue.length} 份</span>
          <span className="m-hint">AI 暂不可用时的人工兜底队列，点卡片进入评分</span>
        </div>
      )}

      {!loaded && <PageLoading tip="加载队列…" minHeight={220} />}
      {loaded && queueError && (
        <PageError
          title="阅卷队列加载失败"
          description="请检查网络连接后重试"
          onRetry={() => loadQueue()}
          style={{ marginBottom: 0 }}
        />
      )}
      {loaded && !queueError && queue.length === 0 && <PageEmpty description="队列为空，全部答卷已确认" />}

      {queue.map((r: any) => (
        <button type="button" className="m-gr-card" key={r.attemptId} onClick={() => openOne(r.attemptId)}>
          <span className="m-gr-card-top">
            <span className="m-gr-name">
              {r.userName}
              <i>{r.userAccount}</i>
            </span>
            <span className={`m-badge ${r.needReview ? 'bad' : 'ok'}`}>{formatPercent(r.confidence)}</span>
          </span>
          <span className="m-gr-exam">{r.examTitle}</span>
          <span className="m-gr-meta">
            <span>简答 {r.essayCount} 题</span>
            <span>留痕 {r.eventCount} 次</span>
            {r.needReview && <span className="m-badge warn">需复核</span>}
          </span>
        </button>
      ))}

      <Drawer
        title="评分"
        placement="bottom"
        height="94%"
        open={open}
        onClose={closeSheet}
        rootClassName="m-drawer"
        styles={{ body: { padding: '0 14px 96px' } }}
        destroyOnClose
      >
        {dLoading && <PageLoading tip="正在加载答卷…" minHeight={240} />}

        {!dLoading && dErr && (
          <PageEmpty
            description={dErr}
            action={
              <button type="button" className="m-mg-link" onClick={() => cur && loadDetail(cur)}>
                重新加载
              </button>
            }
          />
        )}

        {d && (
          <>
            <div className="m-sc-dhead">
              <div>
                <b>{d.userName}</b>
                <span>{d.userAccount}</span>
              </div>
              <span className="m-badge">客观题 {formatScore(d.objectiveScore)} 分</span>
            </div>
            <p className="m-hint">{d.examTitle}</p>

            {(d.items || []).length === 0 && <PageEmpty description="这份答卷没有需要人工评分的题目" />}

            {(d.items || []).map((it: any, i: number) => (
              <section className="m-gr-q" key={it.qid}>
                <div className="m-gr-q-head">
                  <span className="m-badge pri">Q{i + 1}</span>
                  <span className="m-hint">满分 {formatScore(it.score)}</span>
                  <span className="m-gr-q-ai">
                    <RobotOutlined /> AI 建议 {formatScore(it.ai?.score ?? it.awarded)} 分
                  </span>
                </div>

                <div className="m-gr-stem">{it.stem}</div>
                <div className="m-gr-ans">{it.myAnswer || '（未作答）'}</div>

                {it.ai && (
                  <div className="m-gr-ai">
                    <div className="m-gr-ai-t">
                      AI 初评要点 · 置信度 {formatPercent(it.ai.confidence)}
                    </div>
                    {(it.ai.points || []).map((p: any, k: number) => (
                      <div className={`m-gr-ai-p ${p.hit ? 'hit' : 'miss'}`} key={k}>
                        {p.hit ? <CheckCircleFilled /> : <ExclamationCircleFilled />}
                        <span>
                          {p.text}
                          <i>权重 {formatPercent(p.weight)}</i>
                          {p.evidence ? <i>依据 {p.evidence}</i> : null}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="m-gr-score">
                  <button type="button" aria-label="减分" onClick={() => setScore(it.qid, (scores[it.qid] ?? 0) - 1, it.score)}>
                    <MinusOutlined />
                  </button>
                  <input
                    type="number"
                    inputMode="decimal"
                    step="0.5"
                    value={scores[it.qid] ?? 0}
                    onChange={(e) => setScore(it.qid, Number(e.target.value), it.score)}
                  />
                  <button type="button" aria-label="加分" onClick={() => setScore(it.qid, (scores[it.qid] ?? 0) + 1, it.score)}>
                    <PlusOutlined />
                  </button>
                  <span className="m-gr-full">/ {formatScore(it.score)}</span>
                  <button
                    type="button"
                    className="m-gr-quick"
                    onClick={() => setScore(it.qid, Number(it.ai?.score ?? it.awarded ?? 0), it.score)}
                  >
                    AI 分
                  </button>
                  <button type="button" className="m-gr-quick" onClick={() => setScore(it.qid, Number(it.score) || 0, it.score)}>
                    满分
                  </button>
                </div>

                <Input
                  placeholder="评语（可选，学生可在成绩单看到）"
                  value={comments[it.qid] || ''}
                  onChange={(e) => setComments((p) => ({ ...p, [it.qid]: e.target.value }))}
                  style={{ fontSize: 16 }}
                />
              </section>
            ))}
          </>
        )}

        {d && (
          <div className="m-gr-foot">
            <div className="m-gr-total">
              <b>{formatScore(total)}</b>
              <span>/ {formatScore(fullTotal)} 分（简答部分）</span>
            </div>
            <div className="m-gr-foot-acts">
              <button type="button" className="m-mg-act" onClick={fillAi}>
                <ThunderboltOutlined /> 采用 AI 建议（{formatScore(aiTotal)}）
              </button>
              <button type="button" className="m-gr-submit" onClick={confirm} disabled={saving}>
                {saving ? '提交中…' : '确认成绩并进入下一份'}
              </button>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
