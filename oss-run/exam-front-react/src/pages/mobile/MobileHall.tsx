/**
 * 学员端首页（100% 复现方案 A · 竹马极简打卡风）
 *
 * 结构：
 * 1. 顶部课程切换大字 Tab（网络安全 / 警务应用开发 / 电子取证）+ 胶囊搜索
 * 2. 纯蓝周五周考主卡（20 分钟 · 100 分，一键进入考场）
 * 3. 每日任务：左蓝顶「累计打卡」方卡 + 右「今日刷题 / 错题重写」双进度条
 * 4. 蓝/橙切角双卡：题库错题 vs 考试错题（联动双分类错题本与排行榜）
 * 5. 章节题库五灯珠熟练度列表（点击直达单题刷题）
 */
import { useEffect, useMemo, useState } from 'react';
import { CloseOutlined, SearchOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

export default function MobileHall() {
  const nav = useNavigate();
  const [bankData, setBankData] = useState<any>(null);
  const [wrongData, setWrongData] = useState<any>(null);
  const [rankData, setRankData] = useState<any>(null);
  const [hallData, setHallData] = useState<any>(null);
  const [courseId, setCourseId] = useState<string>('');
  const [q, setQ] = useState('');

  useEffect(() => {
    Promise.all([
      endpoints.v2StudentBanks().catch(() => null),
      endpoints.v2WrongRewrites().catch(() => null),
      endpoints.v2Leaderboard().catch(() => null),
      endpoints.hall().catch(() => null)
    ]).then(([b, w, r, h]) => {
      if (b) {
        setBankData(b);
        if (b.courses?.[0]) setCourseId(b.courses[0].id);
      }
      if (w) setWrongData(w);
      if (r) setRankData(r);
      if (h) setHallData(h);
    });
  }, []);

  const courses: any[] = useMemo(() => bankData?.courses || [], [bankData]);
  const summary = bankData?.summary || {};
  const activeCourse = useMemo(
    () => courses.find((c) => c.id === courseId) || courses[0] || null,
    [courses, courseId]
  );

  const chapters = useMemo(() => {
    const list: any[] = activeCourse?.chapters || [];
    const kw = q.trim().toLowerCase();
    if (!kw) return list;
    return list.filter((ch) => `${ch.name} ${ch.bankTitle || ''} ${ch.weeklyExamTitle || ''}`.toLowerCase().includes(kw));
  }, [activeCourse, q]);

  const featuredExam = useMemo(() => {
    const exams: any[] = hallData?.exams || [];
    const firstWithExam = (activeCourse?.chapters || []).find((ch: any) => ch.weeklyExamId);
    if (firstWithExam) {
      const matched = exams.find((e) => e.id === firstWithExam.weeklyExamId);
      if (matched) return matched;
      return {
        id: firstWithExam.weeklyExamId,
        title: firstWithExam.weeklyExamTitle,
        duration: firstWithExam.examDuration || 20,
        totalScore: 100
      };
    }
    return exams.find((e) => e.ongoingAttemptId) || exams.find((e) => e.unlocked) || null;
  }, [activeCourse, hallData]);

  if (!bankData) return <PageLoading tip="正在加载课程题库…" minHeight={280} />;

  const wrongAll: any[] = wrongData?.items || [];
  const bankWrongs = wrongAll.filter((x) => (x.sourceType || 'bank') === 'bank');
  const examWrongs = wrongAll.filter((x) => x.sourceType === 'exam');
  const bankWrongTodo = bankWrongs.filter((x) => x.rewriteStatus !== 'completed').length;
  const examWrongOverdue = examWrongs.filter((x) => x.rewriteStatus === 'overdue').length;
  const totalWrongTodo = wrongAll.filter((x) => x.rewriteStatus !== 'completed').length;
  const wrongDonePct = wrongAll.length ? Math.round(((wrongAll.length - totalWrongTodo) / wrongAll.length) * 100) : 100;

  const avgCorrect = chapters.length
    ? Math.round(chapters.reduce((acc, c) => acc + (c.correctRate || 0), 0) / chapters.length)
    : 75;
  const practicedToday = summary.practicedToday || 0;
  const dailyTarget = 25;
  const dailyPct = Math.min(100, Math.round((practicedToday / dailyTarget) * 100));

  return (
    <>
      {/* 方案 A 顶栏：课程大字 Tab + 胶囊搜索 */}
      <div className="zm-top">
        <div className="zm-tabs">
          {courses.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`zm-tab${activeCourse?.id === c.id ? ' on' : ''}`}
              onClick={() => setCourseId(c.id)}
            >
              {c.name}
            </button>
          ))}
        </div>
        <div className="zm-search">
          <SearchOutlined />
          <input
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索章节、题库或关键词"
            aria-label="搜索章节与题库"
          />
          {q && (
            <button
              type="button"
              onClick={() => setQ('')}
              style={{ border: 'none', background: 'transparent', color: '#8c98ad', cursor: 'pointer' }}
              aria-label="清空"
            >
              <CloseOutlined />
            </button>
          )}
        </div>
      </div>

      {/* 纯蓝周五周考主卡 */}
      {featuredExam && !q.trim() && (
        <section className="zm-hero">
          <h2 style={{ margin: 0, fontSize: 18 }}>{featuredExam.title}</h2>
          <p style={{ marginTop: 6 }}>22 题 · 100 分 · {featuredExam.duration || 20} 分钟</p>
          <div className="zm-hero-foot">
            <button
              type="button"
              className="zm-hero-btn"
              onClick={() =>
                nav(featuredExam.ongoingAttemptId ? `/answer/${featuredExam.ongoingAttemptId}` : `/exam/${featuredExam.id}`)
              }
            >
              {featuredExam.ongoingAttemptId ? '继续考试 →' : '进入考场 →'}
            </button>
          </div>
        </section>
      )}

      {/* 每日任务：左蓝顶累计打卡 + 右双进度条 */}
      {!q.trim() && (
        <>
          <div className="zm-sec-hd">
            <h3>每日任务</h3>
            <button type="button" onClick={() => nav('/reports')}>
              查看成绩报告 ›
            </button>
          </div>

          <div className="zm-daily">
            <div className="zm-checkin">
              <div className="zm-checkin-hd">累计打卡</div>
              <div className="zm-checkin-bd">
                <b>12</b>
                <span>天</span>
              </div>
            </div>
            <div className="zm-bars">
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 5 }}>
                  <span>今日题库刷题</span>
                  <b>
                    {practicedToday} / {dailyTarget} 题
                  </b>
                </div>
                <div className="zm-track">
                  <div className="zm-fill" style={{ width: `${dailyPct}%` }} />
                </div>
              </div>
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 5 }}>
                  <span>错题重写进度</span>
                  <b style={{ color: '#f97316' }}>待重写 {totalWrongTodo} 题</b>
                </div>
                <div className="zm-track">
                  <div className="zm-fill orange" style={{ width: `${wrongDonePct}%` }} />
                </div>
              </div>
            </div>
          </div>

          {/* 蓝/橙左上切角双列卡：题库错题 vs 考试错题 */}
          <div className="zm-qtwo">
            <button type="button" className="zm-qcard" onClick={() => nav('/wrong')}>
              <span className="zm-qcard-top blue">题库错题</span>
              <div className="zm-qcard-body">
                <div>
                  <b>{bankWrongTodo}</b>
                  <span>待重写</span>
                </div>
                <div>
                  <b style={{ color: '#1677ff' }}>{avgCorrect}%</b>
                  <span>正确率</span>
                </div>
              </div>
            </button>

            <button type="button" className="zm-qcard" onClick={() => nav('/wrong')}>
              <span className="zm-qcard-top orange">考试错题</span>
              <div className="zm-qcard-body">
                <div>
                  <b style={{ color: examWrongOverdue > 0 ? '#dc2626' : '#111827' }}>{examWrongOverdue}</b>
                  <span>已逾期</span>
                </div>
                <div>
                  <b style={{ color: '#f97316' }}>
                    {rankData?.myRank ? `第${rankData.myRank.rank}名` : '榜单'}
                  </b>
                  <span>全班排名</span>
                </div>
              </div>
            </button>
          </div>
        </>
      )}

      {/* 章节题库：五灯珠熟练度列表 */}
      <div className="zm-sec-hd">
        <h3>章节题库</h3>
      </div>

      {chapters.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 14px' }}>
          <PageEmpty description="当前课程暂无匹配的章节题库" />
        </div>
      ) : (
        <div className="m-card" style={{ padding: '4px 14px' }}>
          {chapters.map((ch: any, idx: number) => {
            const pct = ch.questionCount ? ch.practicedCount / ch.questionCount : 0;
            const lit = Math.min(5, Math.round(pct * 5));
            return (
              <div
                key={ch.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 10,
                  padding: '13px 0',
                  borderBottom: idx === chapters.length - 1 ? 'none' : '1px solid #f1f4f9'
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: '#111827' }}>{ch.name}</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, fontSize: 12, color: '#8c98ad' }}>
                    <span>熟练度</span>
                    <span className="zm-dots">
                      {[1, 2, 3, 4, 5].map((n) => (
                        <i key={n} className={`zm-dot${n <= lit ? ' on' : ''}`} />
                      ))}
                    </span>
                    <span>
                      {ch.practicedCount}/{ch.questionCount} 道题
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="kb-pill-btn soft"
                  onClick={() => nav(`/practice/${ch.bankId}`)}
                >
                  去刷题
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
