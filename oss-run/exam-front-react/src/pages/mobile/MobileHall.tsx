/**
 * 学员端首页（竹马极简打卡风）
 *
 * 结构：
 * 1. 顶部课程切换大字 Tab + 胶囊搜索
 * 2. 纯蓝周考主卡（题量/满分/时长均取接口字段，大纲为「查看考试详情」）
 * 3. 学习进度：当前课程已练题数 + 题库练习进度 / 错题重写进度（全部由接口字段推导，不写死演示数字）
 * 4. 蓝/橙切角双卡：题库错题直达 /wrong?tab=bank，考试错题直达 /wrong?tab=exam
 * 5. 章节题库五灯珠练习进度列表（点击直达单题刷题）
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CloseOutlined, ReloadOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { formatDateTime } from '../../utils/format';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import { SupportLauncher } from '../../components/MobileSupport';

type LoadResult = { ok: boolean; data: any };
const settle = (p: Promise<any>): Promise<LoadResult> =>
  p.then(
    (data) => ({ ok: true, data }),
    () => ({ ok: false, data: null })
  );

const numOrNull = (v: any): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export default function MobileHall() {
  const nav = useNavigate();
  const [bankData, setBankData] = useState<any>(null);
  const [wrongData, setWrongData] = useState<any>(null);
  const [rankData, setRankData] = useState<any>(null);
  const [hallData, setHallData] = useState<any>(null);
  const [bankState, setBankState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [courseId, setCourseId] = useState<string>('');
  const [q, setQ] = useState('');
  const [heroIdx, setHeroIdx] = useState(0);
  const heroTrackRef = useRef<HTMLDivElement | null>(null);
  /* 服务端时钟偏移（毫秒）：以大厅接口返回的 serverNow 为准，避免手机本地时间不准导致「未开始 / 已结束」显示错位 */
  const serverOffsetRef = useRef(0);
  const [nowTick, setNowTick] = useState<number>(() => Date.now());

  /* 服务端实时同步：管理员发布/下架试卷、题库发布或本人刷题写入后，大厅列表自动刷新 */
  useSyncRefresh(['exam.published', 'exam.status', 'bank.published', 'practice.submitted', 'wrong.submitted', 'exam.graded'], () =>
    setReloadKey((k) => k + 1)
  );

  useEffect(() => {
    let alive = true;
    setBankState('loading');
    Promise.all([
      settle(endpoints.v2StudentBanks()),
      settle(endpoints.v2WrongRewrites()),
      settle(endpoints.v2Leaderboard()),
      settle(endpoints.hall())
    ]).then(([b, w, r, h]) => {
      if (!alive) return;
      if (b.ok && b.data) {
        const data = b.data;
        setBankData(data);
        setBankState('ok');
        const list: any[] = data.courses || [];
        const firstId = list[0]?.id || '';
        setCourseId((prev) => (prev && list.some((c) => c.id === prev) ? prev : firstId));
      } else {
        setBankState('error');
      }
      /* 其余接口失败只降级对应卡片，不影响题库主内容 */
      setWrongData(w.ok ? w.data : null);
      setRankData(r.ok ? r.data : null);
      setHallData(h.ok ? h.data : null);
      if (h.ok && h.data && h.data.serverNow) {
        const serverMs = Date.parse(h.data.serverNow);
        if (Number.isFinite(serverMs)) serverOffsetRef.current = serverMs - Date.now();
      }
      setNowTick(Date.now());
    });
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  /* 每 10 秒刷新一次时钟：到开始时间自动变「进行中」，到截止时间自动变「已结束」 */
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 10000);
    return () => window.clearInterval(timer);
  }, []);

  /** 按管理员设置的开始 / 截止时间计算考试阶段（与后端 unlockState 口径一致） */
  const examPhaseOf = (ex: any): 'upcoming' | 'ongoing' | 'ended' => {
    const nowMs = nowTick + serverOffsetRef.current;
    const startMs = ex && ex.startAt ? new Date(ex.startAt).getTime() : NaN;
    const endMs = ex && ex.endAt ? new Date(ex.endAt).getTime() : NaN;
    if (Number.isFinite(startMs) && nowMs < startMs) return 'upcoming';
    if (Number.isFinite(endMs) && nowMs > endMs) return 'ended';
    return 'ongoing';
  };

  const courses: any[] = useMemo(() => bankData?.courses || [], [bankData]);
  const activeCourse = useMemo(
    () => courses.find((c) => c.id === courseId) || courses[0] || null,
    [courses, courseId]
  );
  const allChapters: any[] = useMemo(() => activeCourse?.chapters || [], [activeCourse]);
  const kw = q.trim().toLowerCase();

  const chapters = useMemo(() => {
    if (!kw) return allChapters;
    return allChapters.filter((ch) => `${ch.name} ${ch.bankTitle || ''} ${ch.weeklyExamTitle || ''}`.toLowerCase().includes(kw));
  }, [allChapters, kw]);

  /* 首页周考轮播：取大厅全部已发布考试（管理员发放的每一场都能左右滑动看到）；
     优先当前课程，接口不可用时回退章节绑定的周考，同标题重复发放只保留最新一场（优先进行中） */
  const heroExams = useMemo(() => {
    const raw: any[] = Array.isArray(hallData?.exams) ? hallData.exams : [];
    let list = raw.filter((e: any) => e && e.id);
    if (list.length) {
      const cid = activeCourse?.id;
      const cname = activeCourse?.name;
      const inCourse = list.filter((e: any) => (cid && e.courseId === cid) || (cname && e.courseName === cname));
      if (inCourse.length) list = inCourse;
    } else {
      const firstWithExam = allChapters.find((ch: any) => ch.weeklyExamId);
      if (firstWithExam) {
        list = [
          {
            id: firstWithExam.weeklyExamId,
            title: firstWithExam.weeklyExamTitle,
            duration: firstWithExam.examDuration || null,
            questionCount: null,
            totalScore: null,
            startAt: firstWithExam.examStartAt || null,
            endAt: firstWithExam.examEndAt || null,
            ongoingAttemptId: null
          }
        ];
      }
    }
    const ordered = [...list].sort(
      (a: any, b: any) => Number(!!b.ongoingAttemptId) - Number(!!a.ongoingAttemptId)
    );
    const seen = new Set<string>();
    const out: any[] = [];
    ordered.forEach((e: any) => {
      const key = String(e.title || e.id || '').trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(e);
    });
    return out;
  }, [activeCourse, allChapters, hallData]);
  const heroCount = heroExams.length;
  const heroCurrent = Math.min(heroIdx, Math.max(0, heroCount - 1));

  const onHeroScroll = useCallback(() => {
    const track = heroTrackRef.current;
    if (!track) return;
    const children = Array.from(track.children) as HTMLElement[];
    if (!children.length) return;
    let best = 0;
    let minDist = Infinity;
    children.forEach((el, i) => {
      const d = Math.abs(el.offsetLeft - track.scrollLeft);
      if (d < minDist) {
        minDist = d;
        best = i;
      }
    });
    setHeroIdx(best);
  }, []);

  const goHero = useCallback((i: number) => {
    const track = heroTrackRef.current;
    const el = track?.children[i] as HTMLElement | undefined;
    if (track && el) track.scrollTo({ left: el.offsetLeft, behavior: 'smooth' });
    setHeroIdx(i);
  }, []);

  /* 切换课程或考试数量变化（实时同步）时回到第一场 */
  useEffect(() => {
    setHeroIdx(0);
    const track = heroTrackRef.current;
    if (track) track.scrollLeft = 0;
  }, [courseId, heroCount]);

  /* 当前课程练习覆盖度（按页签对应课程实时汇总） */
  const courseQuestionCount = allChapters.reduce((a, c) => a + (Number(c.questionCount) || 0), 0);
  const coursePracticedCount = allChapters.reduce(
    (a, c) => a + Math.min(Number(c.practicedCount) || 0, Number(c.questionCount) || 0),
    0
  );
  const courseProgressPct =
    courseQuestionCount > 0 ? Math.min(100, Math.round((coursePracticedCount / courseQuestionCount) * 100)) : null;

  /* 当前课程加权正确率：无练习记录时显示「—」，不再用 75 兜底 */
  const accBase = allChapters.reduce((a, c) => a + (Number(c.practicedCount) || 0), 0);
  const accWeighted = allChapters.reduce(
    (a, c) => a + (Number(c.practicedCount) || 0) * (Number(c.correctRate) || 0),
    0
  );
  const courseAccuracy = accBase > 0 ? Math.round(accWeighted / accBase) : null;

  const wrongReady = !!wrongData;
  const wrongAll: any[] = wrongData?.items || [];
  const wrongSummary = wrongData?.summary || null;
  const bankWrongPending = wrongAll.filter(
    (x) => (x.sourceType || 'bank') === 'bank' && x.rewriteStatus !== 'completed'
  ).length;
  const examWrongOverdue = wrongAll.filter((x) => x.sourceType === 'exam' && x.rewriteStatus === 'overdue').length;

  const sTotal = numOrNull(wrongSummary?.total);
  const sPending = numOrNull(wrongSummary?.pending);
  const sOverdue = numOrNull(wrongSummary?.overdue);
  const sCompleted = numOrNull(wrongSummary?.completed);
  const wrongTotal = sTotal ?? wrongAll.length;
  const wrongCompleted =
    sCompleted ?? wrongAll.filter((x) => x.rewriteStatus === 'completed').length;
  const wrongTodo =
    sPending != null || sOverdue != null
      ? (sPending || 0) + (sOverdue || 0)
      : wrongAll.filter((x) => x.rewriteStatus !== 'completed').length;
  const wrongDonePct = wrongTotal > 0 ? Math.round((wrongCompleted / wrongTotal) * 100) : null;
  const wrongBarPct = !wrongReady ? 0 : wrongTotal === 0 ? 100 : wrongDonePct ?? 0;
  const wrongSummaryText = !wrongReady
    ? '—'
    : wrongTotal === 0
      ? '暂无错题'
      : wrongTodo === 0
        ? '已全部订正'
        : `待重写 ${wrongTodo} 题`;
  const wrongFillCls = wrongReady && wrongTodo === 0 ? ' green' : ' orange';

  const myRankNo = rankData?.myRank?.rank ?? null;

  if (!bankData) {
    if (bankState === 'error') {
      return (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty
            description="课程题库加载失败，请检查网络后重试"
            action={
              <button type="button" className="kb-pill-btn pri" onClick={() => setReloadKey((k) => k + 1)}>
                <ReloadOutlined /> 重新加载
              </button>
            }
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载课程题库…" minHeight={280} />;
  }

  return (
    <>
      {/* 顶栏：课程大字 Tab + 反馈问题 + 胶囊搜索 */}
      <div className="zm-top">
        <div className="zm-top-row">
          <div className="zm-tabs" data-swipe-tabs role="tablist" aria-label="课程切换">
            {courses.map((c) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={activeCourse?.id === c.id}
                className={`zm-tab${activeCourse?.id === c.id ? ' on' : ''}`}
                onClick={() => setCourseId(c.id)}
              >
                {c.name}
              </button>
            ))}
          </div>
          <SupportLauncher />
        </div>
        <div className="zm-search">
          <SearchOutlined aria-hidden />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索章节或题库名称"
            aria-label="搜索章节或题库名称"
            enterKeyHint="search"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ('')}
              style={{ border: 'none', background: 'transparent', color: '#667386', cursor: 'pointer', padding: 4 }}
              aria-label="清空搜索"
            >
              <CloseOutlined />
            </button>
          )}
        </div>
      </div>

      {/* 纯蓝周考主卡：管理员发放的多场考试可左右滑动切换 */}
      {heroCount > 0 && !kw && (
        <section
          className="zm-hero-carousel"
          aria-roledescription="carousel"
          aria-label={`待完成的考试，共 ${heroCount} 场`}
        >
          <div className="zm-hero-track" ref={heroTrackRef} onScroll={onHeroScroll}>
            {heroExams.map((ex: any, idx: number) => {
              const meta = [
                ex.questionCount ? `${ex.questionCount} 题` : '',
                ex.totalScore ? `${ex.totalScore} 分` : '',
                ex.duration ? `${ex.duration} 分钟` : ''
              ]
                .filter(Boolean)
                .join(' · ');
              const phase = examPhaseOf(ex);
              const canContinue = !!ex.ongoingAttemptId && phase !== 'ended';
              return (
                <article
                  key={ex.id || `hero-${idx}`}
                  className="zm-hero"
                  aria-roledescription="slide"
                  aria-label={`第 ${idx + 1} 场，共 ${heroCount} 场：${ex.title || '周考'}`}
                >
                  <div className="zm-hero-head">
                    {canContinue ? (
                      <span className="zm-hero-tag">考试进行中</span>
                    ) : phase === 'upcoming' ? (
                      <span className="zm-hero-tag zm-hero-tag-ghost">未开始</span>
                    ) : phase === 'ended' ? (
                      <span className="zm-hero-tag zm-hero-tag-ended">已结束</span>
                    ) : (
                      <span className="zm-hero-tag zm-hero-tag-ghost">
                        待考 {idx + 1}/{heroCount}
                      </span>
                    )}
                  </div>
                  <h2 className="hm-hero-title">{ex.title || '本周周考'}</h2>
                  {meta && <p>{meta}</p>}
                  {(ex.startAt || ex.endAt) && (
                    <div className="zm-hero-times">
                      {ex.startAt ? (
                        <span>
                          <i>开始</i>
                          {formatDateTime(ex.startAt)}
                        </span>
                      ) : null}
                      {ex.endAt ? (
                        <span>
                          <i>截止</i>
                          {formatDateTime(ex.endAt)}
                        </span>
                      ) : null}
                    </div>
                  )}
                  <div className="zm-hero-foot">
                    <button
                      type="button"
                      className="zm-hero-btn"
                      onClick={() => nav(canContinue ? `/answer/${ex.ongoingAttemptId}` : `/exam/${ex.id}`)}
                    >
                      {canContinue ? '继续考试 →' : '查看考试详情 →'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          {heroCount > 1 && (
            <div className="zm-hero-dots">
              <div className="zm-hero-dots-list" role="tablist" aria-label="切换考试">
                {heroExams.map((ex: any, idx: number) => (
                  <button
                    key={ex.id || `dot-${idx}`}
                    type="button"
                    role="tab"
                    aria-selected={idx === heroCurrent}
                    aria-label={`第 ${idx + 1} 场：${ex.title || '周考'}`}
                    className={`zm-hero-dot${idx === heroCurrent ? ' on' : ''}`}
                    onClick={() => goHero(idx)}
                  />
                ))}
              </div>
              <span className="zm-hero-count">
                {heroCurrent + 1} / {heroCount} · 左右滑动查看全部
              </span>
            </div>
          )}
        </section>
      )}

      {/* 学习进度：当前课程已练 + 题库进度 / 错题进度 */}
      {!kw && (
        <>
          <div className="zm-sec-hd">
            <h3>学习进度</h3>
            <button type="button" onClick={() => nav('/reports')}>
              历史评分报告 ›
            </button>
          </div>

          <div className="zm-daily">
            <div className="zm-checkin">
              <div className="zm-checkin-hd">当前课程已练</div>
              <div className="zm-checkin-bd">
                {courseQuestionCount > 0 ? (
                  <>
                    <b>{coursePracticedCount}</b>
                    <span>题</span>
                  </>
                ) : (
                  <b style={{ fontSize: 24 }}>—</b>
                )}
              </div>
            </div>
            <div className="zm-bars">
              <div>
                <div className="hm-bar-row">
                  <span>题库练习进度</span>
                  <b>{courseQuestionCount > 0 ? `${coursePracticedCount}/${courseQuestionCount} 题` : '—'}</b>
                </div>
                <div
                  className="zm-track"
                  role="progressbar"
                  aria-label="题库练习进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={courseProgressPct ?? 0}
                >
                  <div className="zm-fill" style={{ width: `${courseProgressPct ?? 0}%` }} />
                </div>
              </div>
              <div>
                <div className="hm-bar-row">
                  <span>错题重写进度</span>
                  <b style={{ color: !wrongReady ? '#667386' : wrongTodo === 0 ? '#059669' : '#c2410c' }}>
                    {wrongSummaryText}
                  </b>
                </div>
                <div
                  className="zm-track"
                  role="progressbar"
                  aria-label="错题重写进度"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={wrongBarPct}
                >
                  <div className={`zm-fill${wrongFillCls}`} style={{ width: `${wrongBarPct}%` }} />
                </div>
              </div>
            </div>
          </div>

          {/* 蓝/橙左上切角双列卡：分别直达错题本对应分类 */}
          <div className="zm-qtwo">
            <button
              type="button"
              className="zm-qcard"
              aria-label={`题库错题：${wrongReady ? `待重写 ${bankWrongPending} 题` : '数据未加载'}${
                courseAccuracy != null ? `，正确率 ${courseAccuracy}%` : ''
              }，点击查看题库错题`}
              onClick={() => nav('/wrong?tab=bank')}
            >
              <span className="zm-qcard-top blue">题库错题</span>
              <RightOutlined className="zm-qcard-arrow" aria-hidden />
              <div className="zm-qcard-body">
                <div>
                  <b>{wrongReady ? bankWrongPending : '—'}</b>
                  <span>待重写</span>
                </div>
                <div>
                  <b style={{ color: '#1677ff' }}>{courseAccuracy != null ? `${courseAccuracy}%` : '—'}</b>
                  <span>正确率</span>
                </div>
              </div>
            </button>

            <button
              type="button"
              className="zm-qcard"
              aria-label={`考试错题：${wrongReady ? `已逾期 ${examWrongOverdue} 题` : '数据未加载'}，${
                myRankNo ? `全班排名第 ${myRankNo} 名` : '暂无排名'
              }，点击查看考试错题`}
              onClick={() => nav('/wrong?tab=exam')}
            >
              <span className="zm-qcard-top orange">考试错题</span>
              <RightOutlined className="zm-qcard-arrow" aria-hidden />
              <div className="zm-qcard-body">
                <div>
                  <b style={{ color: wrongReady && examWrongOverdue > 0 ? '#dc2626' : '#111827' }}>
                    {wrongReady ? examWrongOverdue : '—'}
                  </b>
                  <span>已逾期</span>
                </div>
                <div>
                  <b style={{ color: '#c2410c' }}>{myRankNo ? `第${myRankNo}名` : '—'}</b>
                  <span>全班排名</span>
                </div>
              </div>
            </button>
          </div>
        </>
      )}

      {/* 章节题库：五灯珠练习进度列表 */}
      <div className="zm-sec-hd">
        <h3>章节题库</h3>
        <span style={{ color: '#667386', fontWeight: 600 }}>
          {kw ? `匹配 ${chapters.length} 个章节` : `共 ${allChapters.length} 个章节`}
        </span>
      </div>

      {chapters.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 14px' }}>
          <PageEmpty
            description={kw ? `没有找到包含「${q.trim()}」的章节` : '当前课程暂无章节题库'}
            action={
              kw ? (
                <button type="button" className="kb-pill-btn soft" onClick={() => setQ('')}>
                  清空搜索
                </button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="m-card hm-chapters">
          {chapters.map((ch: any, idx: number) => {
            const qCount = Number(ch.questionCount) || 0;
            const pCount = Math.min(qCount, Number(ch.practicedCount) || 0);
            const ratio = qCount ? pCount / qCount : 0;
            const lit = qCount ? Math.min(5, Math.round(ratio * 5)) : 0;
            const cta = pCount === 0 ? '去刷题' : pCount >= qCount ? '再刷一轮' : '继续刷题';
            return (
              <div
                key={ch.id}
                className="hm-ch-row"
                style={{ borderBottom: idx === chapters.length - 1 ? 'none' : '1px solid #f1f4f9' }}
              >
                <div className="hm-ch-main">
                  <div className="hm-ch-name">{ch.name}</div>
                  <div className="hm-ch-meta">
                    <span className="zm-dots" aria-hidden="true">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <i key={n} className={`zm-dot${n <= lit ? ' on' : ''}`} />
                      ))}
                    </span>
                    <span>{qCount ? `已练 ${pCount}/${qCount} 题` : '题量待同步'}</span>
                  </div>
                </div>
                <button
                  type="button"
                  className="kb-pill-btn soft hm-ch-btn"
                  aria-label={`${cta}：${ch.name}`}
                  onClick={() => {
                    if (cta === '再刷一轮') {
                      /* 再刷一轮：先清空上一轮做题痕迹再进入，从第 1 题重新开始；继续刷题则保留并恢复上次进度 */
                      endpoints
                        .v2PracticeResetSession(ch.bankId)
                        .catch(() => {})
                        .finally(() => nav(`/practice/${ch.bankId}`));
                    } else {
                      nav(`/practice/${ch.bankId}`);
                    }
                  }}
                >
                  {cta}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
