/**
 * 移动端 AI 命题工作台
 *
 * 三步与 PC 完全一致：选择章节 → 命题参数 → 审核入库，接口同一批：
 *   课程     GET  /api/v1/courses
 *   章节     GET  /api/v1/meta、GET /api/v1/chapters/:id（正文 + 知识点）
 *   命题     POST /api/v1/ai/jobs、GET /api/v1/ai/jobs/:id（轮询进度）、POST /api/v1/ai/jobs/:id/review
 *
 * 与 PC 的差异：
 * 1. 版式：步骤条改为可点的胶囊；课程/章节 = chips + 列表；候选卡逐题给「通过 / 淘汰」。
 * 2. **长任务可离开页面**：PC 离开页面即清掉定时器、丢掉当前任务；移动端把 jobId 存进
 *    sessionStorage，返回页面（或从后台切回）时自动续上轮询，命题过程在服务端继续跑。
 * 3. 命题参数（题量 3-20、知识点多选）与审核口径（只提交未审的候选、淘汰统一带原因）沿用 PC。
 */
import { useEffect, useRef, useState } from 'react';
import { App as AntApp } from 'antd';
import { ArrowRightOutlined, CheckOutlined, ReloadOutlined, ThunderboltOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { fmtAnswer, optionsOf } from '../../utils/paper';
import PageLoading from '../../components/PageLoading';
import StatusBadge from './MobileBadge';

/** 任务终态：后端统一返回 completed；保留兼容取值，避免历史任务卡在进行中 */
const DONE_STATUS = ['completed', 'done', 'reviewed', 'success'];
const FAIL_STATUS = ['failed', 'error', 'cancelled', 'canceled'];
const MAX_POLL = 60; // 60 × 1.2s ≈ 72s
const JOB_KEY = 'yj_mw_job';

const STEP_META = [
  { title: '选择章节', desc: '课程 → 章节' },
  { title: '命题参数', desc: '知识点与题量' },
  { title: '审核入库', desc: '逐题通过 / 淘汰' }
];

export default function MobileWorkbench() {
  const nav = useNavigate();
  const { message: msg } = AntApp.useApp();

  const [step, setStep] = useState(0);
  const [courses, setCourses] = useState<any[]>([]);
  const [courseId, setCourseId] = useState<string>();
  const [chapters, setChapters] = useState<any[]>([]);
  const [chapterId, setChapterId] = useState<string>();
  const [chapter, setChapter] = useState<any>(null);
  const [loadingChapter, setLoadingChapter] = useState(false);
  const [kpIds, setKpIds] = useState<string[]>([]);
  const [count, setCount] = useState(10);

  const [jobId, setJobId] = useState<string>();
  const [job, setJob] = useState<any>(null);
  const [decisions, setDecisions] = useState<Record<string, 'approve' | 'reject'>>({});
  const [approving, setApproving] = useState(false);
  const [bodyOpen, setBodyOpen] = useState(false);

  const timer = useRef<any>(null);
  const seededFor = useRef<string>('');
  const notified = useRef<string>('');

  useEffect(() => {
    endpoints
      .courses()
      .then((r: any) => setCourses(r.items || []))
      .catch(() => {});
  }, []);

  const stopPoll = () => {
    if (timer.current) {
      clearInterval(timer.current);
      timer.current = null;
    }
  };

  /** 轮询命题进度：先立即拉一次，再每 1.2s 拉一次；服务端任务不依赖前端，离开页面后仍继续 */
  const poll = (id: string) => {
    stopPoll();
    let ticks = 0;

    const run = async () => {
      try {
        const j = await endpoints.job(id);
        const st = String(j?.status || '');
        const list = j?.candidates || [];
        const finished = !!j?.progress?.done || DONE_STATUS.includes(st);

        if (finished) {
          stopPoll();
          if (seededFor.current !== id) {
            seededFor.current = id;
            const seed: Record<string, 'approve' | 'reject'> = {};
            list.forEach((c: any) => {
              seed[c.id] = c.review === 'rejected' ? 'reject' : 'approve';
            });
            setDecisions(seed);
          }
          setJob({ ...j, status: 'completed' });
          if (notified.current !== id) {
            notified.current = id;
            if (list.length) msg.success('命题完成，请审核候选题');
            else msg.warning('本次未生成候选题，请调整章节或参数后重试');
          }
          return;
        }

        if (FAIL_STATUS.includes(st)) {
          stopPoll();
          setJob(j);
          msg.warning('命题任务未完成，请重试');
          return;
        }

        setJob(j);
        ticks += 1;
        if (ticks >= MAX_POLL) {
          stopPoll();
          msg.warning('命题耗时较长，已暂停自动刷新；任务仍在后台执行，稍后回来可继续查看');
        }
      } catch (e: any) {
        stopPoll();
        msg.error(e?.message || '命题进度查询失败，请重试');
      }
    };

    run();
    timer.current = setInterval(run, 1200);
  };

  /* 回到页面续上任务：PC 离开即中断，移动端按长任务处理 */
  useEffect(() => {
    const saved = sessionStorage.getItem(JOB_KEY);
    if (saved) {
      setJobId(saved);
      setStep(2);
      poll(saved);
    }
    return () => stopPoll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* 从后台切回（微信/浏览器切页会暂停定时器）时补一次状态，避免停在旧百分比 */
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const saved = sessionStorage.getItem(JOB_KEY);
      if (saved && job?.status !== 'completed') poll(saved);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status]);

  const pickCourse = async (id: string) => {
    setCourseId(id);
    setChapterId(undefined);
    setChapter(null);
    try {
      const meta = await endpoints.meta();
      setChapters((meta.chapters || []).filter((c: any) => c.courseId === id));
    } catch {
      setChapters([]);
    }
  };

  const pickChapter = async (id: string) => {
    setChapterId(id);
    setKpIds([]);
    setLoadingChapter(true);
    try {
      const ch = await endpoints.chapter(id);
      setChapter(ch);
    } catch {
      setChapter(null);
    } finally {
      setLoadingChapter(false);
    }
  };

  const generate = async () => {
    if (!chapterId) return msg.warning('请先选择章节');
    try {
      const r: any = await endpoints.createJob({ chapterId, count, kpIds: kpIds.length ? kpIds : undefined });
      setJobId(r.jobId);
      sessionStorage.setItem(JOB_KEY, r.jobId);
      seededFor.current = '';
      notified.current = '';
      setJob(null);
      setDecisions({});
      setStep(2);
      poll(r.jobId);
    } catch (e: any) {
      msg.error(e?.message || '命题任务创建失败，请重试');
    }
  };

  const submitReview = async () => {
    const cands = job?.candidates || [];
    const approve = cands.filter((c: any) => !c.review && decisions[c.id] === 'approve').map((c: any) => c.id);
    const reject = cands
      .filter((c: any) => !c.review && decisions[c.id] === 'reject')
      .map((c: any) => ({ id: c.id, reason: '教师审核淘汰' }));
    if (!approve.length && !reject.length) return msg.warning('没有待提交的候选题');
    setApproving(true);
    try {
      const r: any = await endpoints.reviewJob(jobId!, { approve, reject });
      msg.success(`审核完成：通过 ${r?.created ?? approve.length} 题，淘汰 ${reject.length} 题`);
      stopPoll();
      sessionStorage.removeItem(JOB_KEY);
      setStep(0);
      setJob(null);
      setJobId(undefined);
      setDecisions({});
      setChapterId(undefined);
      setChapter(null);
      setKpIds([]);
      if ((r?.created ?? approve.length) > 0) nav('/ai-bank');
    } finally {
      setApproving(false);
    }
  };

  const abandon = () => {
    stopPoll();
    sessionStorage.removeItem(JOB_KEY);
    setJob(null);
    setJobId(undefined);
    setDecisions({});
    setStep(1);
  };

  const resetStep = (target: number) => {
    if (target === 2 && !jobId) return;
    if (target < 2) {
      stopPoll();
      sessionStorage.removeItem(JOB_KEY);
      setJob(null);
      setJobId(undefined);
    }
    setStep(target);
  };

  const cands = job?.candidates || [];
  const pending = cands.filter((c: any) => !c.review);
  const approveCount = pending.filter((c: any) => decisions[c.id] === 'approve').length;
  const rejectCount = pending.length - approveCount;
  const flagged = cands.filter((c: any) => (c.issues || []).length > 0).length;
  const course = courses.find((c) => c.id === courseId);
  const progress = Math.max(0, Math.min(100, Number(job?.progress?.percent || 0)));
  const chapterMeta = chapters.find((c: any) => c.id === chapterId);

  const bodyLines = (() => {
    const body = chapter?.body;
    if (Array.isArray(body)) return body.filter((x: any) => typeof x === 'string' && x.trim());
    if (typeof body === 'string' && body.trim()) return [body];
    return [];
  })();

  return (
    <div className="m-wb-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>AI 命题工作台</h2>
          <span>按章节与知识点生成候选题，审核通过后归档题库</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="查看题库" onClick={() => nav('/ai-bank')}>
          <ArrowRightOutlined />
        </button>
      </div>

      {/* 步骤胶囊：已完成的步骤可点回，第三步没有任务时不可点（与 PC 一致） */}
      <div className="m-wb-steps">
        {STEP_META.map((s, i) => (
          <button
            key={s.title}
            type="button"
            className={`m-wb-step${step === i ? ' on' : ''}${step > i ? ' done' : ''}${
              i === 2 && !jobId ? ' off' : ''
            }`}
            onClick={() => resetStep(i)}
          >
            <i>{step > i ? <CheckOutlined /> : i + 1}</i>
            <span>
              <b>{s.title}</b>
              <em>{s.desc}</em>
            </span>
          </button>
        ))}
      </div>

      {/* ---------- 第一步：课程与章节 ---------- */}
      {step === 0 && (
        <>
          <div className="m-card">
            <div className="m-card-title">
              选择课程
              <span className="m-sub">共 {courses.length} 门</span>
            </div>
            {courses.length === 0 ? (
              <PageLoading tip="正在加载课程…" minHeight={120} />
            ) : (
              <div className="m-wb-courses">
                {courses.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`m-wb-course${courseId === c.id ? ' on' : ''}`}
                    onClick={() => pickCourse(c.id)}
                  >
                    <b>{c.name}</b>
                    <span>
                      {c.chapterCount} 章 · 已有 {c.questionCount} 题
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="m-card">
            <div className="m-card-title">
              章节
              <span className="m-sub">{course ? course.name : '先选课程'}</span>
            </div>
            {!courseId ? (
              <div className="m-hint" style={{ padding: '14px 0', textAlign: 'center' }}>
                选择课程后在这里列出章节
              </div>
            ) : chapters.length === 0 ? (
              <PageLoading tip="正在加载章节…" minHeight={110} />
            ) : (
              <div className="m-wb-chapters">
                {chapters.map((ch: any) => (
                  <button
                    key={ch.id}
                    type="button"
                    className={`m-wb-chapter${chapterId === ch.id ? ' on' : ''}`}
                    onClick={() => pickChapter(ch.id)}
                  >
                    <span className="nm">{ch.name}</span>
                    <span className="n">{(ch.kps || []).length} 知识点</span>
                    {chapterId === ch.id && <CheckOutlined />}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="m-wb-foot">
            <button
              type="button"
              className="m-gr-submit"
              disabled={!chapter || loadingChapter}
              onClick={() => setStep(1)}
            >
              下一步：配置命题参数
            </button>
          </div>
        </>
      )}

      {/* ---------- 第二步：参数 ---------- */}
      {step === 1 && chapter && (
        <>
          <div className="m-card">
            <div className="m-card-title">
              {chapter.name}
              <span className="m-sub">教材正文（只读引用）</span>
            </div>
            <div className="m-wb-body">
              {bodyLines.length === 0 ? (
                <div className="m-wb-note">
                  本章正文由自学平台维护，考试平台只同步课程目录（课时标题与时长），未同步正文。
                  命题将依据课时大纲生成，溯源标记为「课时大纲」。
                </div>
              ) : (
                bodyLines.slice(0, bodyOpen ? undefined : 4).map((p: string, i: number) => <p key={i}>{p}</p>)
              )}
            </div>
            {bodyLines.length > 4 && (
              <button type="button" className="m-wb-more" onClick={() => setBodyOpen((v) => !v)}>
                {bodyOpen ? '收起正文' : `展开全部正文（${bodyLines.length} 段）`}
              </button>
            )}

            <div className="m-card-title" style={{ marginTop: 12 }}>
              知识点范围
              <span className="m-sub">不选则整章覆盖</span>
            </div>
            <div className="m-dl-cat-chips">
              {(chapter.kps || []).map((k: any) => {
                const on = kpIds.includes(k.id);
                return (
                  <button
                    key={k.id}
                    type="button"
                    className={`m-chip${on ? ' on' : ''}`}
                    onClick={() =>
                      setKpIds((prev) => (on ? prev.filter((x) => x !== k.id) : [...prev, k.id]))
                    }
                  >
                    {on && <CheckOutlined />} {k.name} {k.questionCount}
                  </button>
                );
              })}
              {(chapter.kps || []).length === 0 && <span className="m-hint">本章暂无知识点目录</span>}
            </div>
          </div>

          <div className="m-card">
            <div className="m-card-title">
              <ThunderboltOutlined style={{ color: '#C89B3C' }} />
              生成参数
            </div>
            <div className="m-wb-count">
              <button
                type="button"
                className="m-wb-count-btn"
                disabled={count <= 3}
                onClick={() => setCount((c) => Math.max(3, c - 1))}
                aria-label="减少题量"
              >
                −
              </button>
              <b>{count}</b>
              <button
                type="button"
                className="m-wb-count-btn"
                disabled={count >= 20}
                onClick={() => setCount((c) => Math.min(20, c + 1))}
                aria-label="增加题量"
              >
                +
              </button>
              <span className="m-hint">3 - 20 题</span>
            </div>
            <input
              type="range"
              className="m-wb-range"
              min={3}
              max={20}
              step={1}
              value={count}
              onChange={(e) => setCount(Number(e.target.value))}
            />

            <div className="m-wb-sum">
              {[
                ['课程', course?.name || '-'],
                ['章节', chapter.name],
                ['知识点', kpIds.length ? `${kpIds.length} 个已选` : '整章覆盖'],
                ['拟生成', `${count} 题候选`],
                ['耗时预估', `约 ${Math.max(1, Math.round(count * 0.8))} 分钟`]
              ].map(([k, v]) => (
                <div className="m-wb-sum-row" key={k}>
                  <span>{k}</span>
                  <b>{v}</b>
                </div>
              ))}
            </div>

            <div className="m-wb-note" style={{ marginTop: 10 }}>
              · 题干与解析会自动附带章节出处，便于溯源与复核；<br />
              · 与已入库题目相似度高于 0.90 的候选题会被判重拦截；<br />
              · 生成结果全部为候选状态，审核通过后才写入题库。
            </div>
          </div>

          <div className="m-wb-foot">
            <button type="button" className="m-mg-act" onClick={() => setStep(0)}>
              上一步
            </button>
            <button type="button" className="m-gr-submit" onClick={generate}>
              <ThunderboltOutlined /> 开始命题
            </button>
          </div>
        </>
      )}

      {/* ---------- 第三步：进度 / 审核 ---------- */}
      {step === 2 && (
        <>
          {(!job || job.status !== 'completed' || !cands.length) && (
            <div className="m-card">
              {job?.status === 'completed' ? (
                <>
                  <div className="m-card-title">本次未生成候选题</div>
                  <div className="m-hint">可返回上一步调整知识点范围或题量后重新命题。</div>
                  <div className="m-ai-form-acts">
                    <button type="button" className="m-mg-act" onClick={abandon}>
                      返回调整
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <div className="m-card-title">
                    <ThunderboltOutlined style={{ color: 'var(--yj-pri)' }} />
                    {job?.progress?.stage || '抽取正文要点 → 生成候选 → 自检与查重'}
                    <span className="m-wb-pct">{progress}%</span>
                  </div>
                  <div className="m-wb-prog">
                    <i style={{ width: `${Math.max(6, progress)}%` }} />
                  </div>
                  <div className="m-hint" style={{ marginTop: 8 }}>
                    命题在服务端执行，<b>可以离开本页面</b>：回到这里或从后台切回会自动续上进度；
                    完成后候选题会列在此处，逐题通过或淘汰。
                  </div>
                  <div className="m-wb-sum" style={{ marginTop: 10 }}>
                    {[
                      ['课程', course?.name || '-'],
                      ['章节', chapterMeta?.name || chapter?.name || '-'],
                      ['知识点', kpIds.length ? `${kpIds.length} 个` : '整章覆盖'],
                      ['题量', `${count} 题候选`]
                    ].map(([k, v]) => (
                      <div className="m-wb-sum-row" key={k}>
                        <span>{k}</span>
                        <b>{v}</b>
                      </div>
                    ))}
                  </div>
                  <div className="m-ai-form-acts">
                    <button type="button" className="m-mg-act" onClick={abandon}>
                      放弃本次命题
                    </button>
                    {jobId && (
                      <button type="button" className="m-gr-submit" onClick={() => poll(jobId)}>
                        立即刷新进度
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {job && job.status === 'completed' && cands.length > 0 && (
            <>
              <div className="m-card m-wb-review-head">
                <div className="m-wb-review-sum">
                  <span className="m-badge ok">
                    <CheckOutlined /> 通过 {approveCount}
                  </span>
                  <span className="m-badge bad">淘汰 {rejectCount}</span>
                  <span className="m-badge">共 {cands.length} 题</span>
                </div>
                <div className="m-hint">
                  {flagged
                    ? `其中 ${flagged} 题命中重复或自检告警，建议复核后再入库`
                    : '全部通过自检与相似度判重（阈值 0.90），均携带正文溯源'}
                </div>
                <div className="m-wb-bulk">
                  <button
                    type="button"
                    className="m-mg-act"
                    disabled={!pending.length}
                    onClick={() =>
                      setDecisions(Object.fromEntries(pending.map((c: any) => [c.id, 'approve'])) as any)
                    }
                  >
                    全部通过
                  </button>
                  <button
                    type="button"
                    className="m-mg-act"
                    disabled={!pending.length}
                    onClick={() =>
                      setDecisions(Object.fromEntries(pending.map((c: any) => [c.id, 'reject'])) as any)
                    }
                  >
                    全部淘汰
                  </button>
                </div>
              </div>

              {cands.map((c: any, i: number) => {
                const d = decisions[c.id] || 'approve';
                const issues = c.issues || [];
                return (
                  <article className={`m-wb-cand${d === 'reject' ? ' reject' : ''}`} key={c.id}>
                    <div className="m-wb-cand-head">
                      <span className="no">{String(i + 1).padStart(2, '0')}</span>
                      <StatusBadge kind="questionType" value={c.type} />
                      <StatusBadge kind="difficulty" value={c.difficulty} />
                      {c.review && <StatusBadge kind="reviewStatus" value={c.review} />}
                    </div>

                    <p className="m-ai-stem open">{c.stem}</p>

                    {optionsOf(c).length > 0 && (
                      <div className="m-ai-opts">
                        {optionsOf(c).map((o: any) => (
                          <div className="m-ai-opt" key={o.id}>
                            {c.type === 'judge' ? (
                              o.content
                            ) : (
                              <>
                                <b>{o.id}.</b> {o.content}
                              </>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="m-wb-ans">
                      <span>
                        答案 <b>{fmtAnswer(c) || '—'}</b>
                      </span>
                      <span className="m-hint">解析 {c.analysis || '—'}</span>
                    </div>

                    <div className="m-mg-tags">
                      {issues.length === 0 ? (
                        <span className="m-badge ok">自检通过</span>
                      ) : (
                        <span className="m-badge warn">{issues.map((x: any) => x.text).join('；')}</span>
                      )}
                    </div>

                    {!c.review ? (
                      <div className="m-wb-verdict">
                        <button
                          type="button"
                          className={`${d === 'approve' ? 'on ok' : ''}`}
                          onClick={() => setDecisions((p) => ({ ...p, [c.id]: 'approve' }))}
                        >
                          通过
                        </button>
                        <button
                          type="button"
                          className={`${d === 'reject' ? 'on no' : ''}`}
                          onClick={() => setDecisions((p) => ({ ...p, [c.id]: 'reject' }))}
                        >
                          淘汰
                        </button>
                      </div>
                    ) : (
                      <div className="m-hint" style={{ marginTop: 8 }}>
                        该题已审核，无需再次提交
                      </div>
                    )}
                  </article>
                );
              })}

              <div className="m-card">
                <div className="m-hint">
                  审核通过的题目将归档至「AI 题库」，可按学科、章节、知识点、题型、难度检索与管理；
                  淘汰题目保留原因供回溯。
                </div>
              </div>

              <div className="m-wb-foot">
                <button type="button" className="m-mg-act" onClick={() => resetStep(1)}>
                  <ReloadOutlined /> 重新命题
                </button>
                <button
                  type="button"
                  className="m-gr-submit"
                  disabled={!pending.length || approving}
                  onClick={submitReview}
                >
                  {approving ? '提交中…' : `提交审核（${approveCount} / ${rejectCount}）`}
                </button>
              </div>
            </>
          )}
        </>
      )}

    </div>
  );
}
