/**
 * 教师端首页：学情与成绩合一（支持展开每次考试/每个题库全班情况 + 分考试异常监测与科学流程线详情）
 */
import { useEffect, useState } from 'react';
import { Drawer } from 'antd';
import {
  AlertFilled,
  CheckCircleFilled,
  ClockCircleOutlined,
  DownOutlined,
  RightOutlined,
  UpOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useSession } from '../../contexts/session';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';

export default function MobileTeacherOverview() {
  const nav = useNavigate();
  const { user } = useSession();
  const [data, setData] = useState<any>(null);
  const [anomData, setAnomData] = useState<any>(null);
  const [examFilter, setExamFilter] = useState<string>('ALL');
  const [sectionTab, setSectionTab] = useState<'exam' | 'bank' | 'anomaly'>('exam');
  const [openKey, setOpenKey] = useState<string>('');
  const [detailItem, setDetailItem] = useState<any>(null);
  const [overviewError, setOverviewError] = useState(false);
  const [overviewReload, setOverviewReload] = useState(0);
  const [anomError, setAnomError] = useState(false);
  const [anomReload, setAnomReload] = useState(0);

  /* 服务端实时同步：学员交卷、AI 评分、阅卷确认、刷题/错题写入、管理员反馈与异常复核 → 学情与异常面板自动刷新 */
  useSyncRefresh(
    [
      'exam.submitted',
      'exam.graded',
      'exam.ai_scored',
      'practice.submitted',
      'wrong.submitted',
      'notice.*',
      'anomaly.*',
      'teacher.follow',
      'exam.published'
    ],
    () => {
      setOverviewReload((k) => k + 1);
      setAnomReload((k) => k + 1);
    }
  );

  useEffect(() => {
    let alive = true;
    setOverviewError(false);
    endpoints
      .v2TeacherOverview()
      .then((r) => {
        if (alive) setData(r);
      })
      .catch(() => {
        if (alive) setOverviewError(true);
      });
    return () => {
      alive = false;
    };
  }, [overviewReload]);

  useEffect(() => {
    let alive = true;
    setAnomError(false);
    endpoints
      .v2TeacherAnomalies(examFilter)
      .then((r) => {
        if (alive) setAnomData(r);
      })
      .catch(() => {
        if (alive) setAnomError(true);
      });
    return () => {
      alive = false;
    };
  }, [examFilter, anomReload]);

  if (!data) {
    if (overviewError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="全班学情加载失败"
            description="请检查网络连接后重试"
            onRetry={() => setOverviewReload((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载全班学情…" minHeight={280} />;
  }

  const s = data.summary || {};
  const examBreakdown: any[] = data.examBreakdown || [];
  const bankBreakdown: any[] = data.bankBreakdown || [];
  const anomExams: any[] = anomData?.exams || [];
  const anomItems: any[] = anomData?.items || [];

  return (
    <>
      {/* 方案 A 纯蓝学情总览头 */}
      <section className="kb-me-hero">
        <div className="kb-me-hero-top">
          <h2 style={{ margin: 0, fontSize: 17 }}>全班学情总览</h2>
        </div>
        {(user?.classNames || []).length > 0 && (
          <div className="kb-me-hero-classes">任教班级：{(user?.classNames || []).join('、')}</div>
        )}
        <div className="zm-grid4">
          <div className="zm-mini"><b>{s.avgBankProgress ?? 0}%</b><span>题库完成</span></div>
          <div className="zm-mini"><b>{s.weeklyExamRate ?? 0}%</b><span>周考参考</span></div>
          <div className="zm-mini"><b>{formatScore(s.avgExamScore ?? 0)}</b><span>周考均分</span></div>
          <div className="zm-mini"><b>{s.wrongRewriteRate ?? 0}%</b><span>错题重写</span></div>
        </div>
      </section>

      {/* 三视图切换：每次考试 / 每个题库 / 分考试异常监测（左右滑屏直接切换本组标签） */}
      <div className="zm-seg" data-swipe-tabs role="tablist" aria-label="学情视图切换" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
        <button type="button" className={sectionTab === 'exam' ? 'on' : ''} onClick={() => setSectionTab('exam')}>
          历次考试 ({examBreakdown.length})
        </button>
        <button type="button" className={sectionTab === 'bank' ? 'on' : ''} onClick={() => setSectionTab('bank')}>
          各周题库 ({bankBreakdown.length})
        </button>
        <button type="button" className={sectionTab === 'anomaly' ? 'on' : ''} onClick={() => setSectionTab('anomaly')}>
          异常监测 ({s.totalAnomalies || 0})
        </button>
      </div>

      {/* 1. 历次考试全班情况（点击展开详情） */}
      {sectionTab === 'exam' &&
        examBreakdown.map((ex) => {
          const isOpen = openKey === ex.examId;
          return (
            <section key={ex.examId} className="m-card" style={{ padding: 0, overflow: 'hidden' }}>
              <button
                type="button"
                onClick={() => setOpenKey(isOpen ? '' : ex.examId)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: 14,
                  border: 'none',
                  background: '#fff',
                  textAlign: 'left',
                  cursor: 'pointer'
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <b style={{ fontSize: 14.5, color: '#111827' }}>{ex.title}</b>
                    {ex.anomalyCount > 0 && <span className="kb-tag red">异常 {ex.anomalyCount}</span>}
                  </div>
                  <div style={{ fontSize: 12, color: '#6b788e', marginTop: 5 }}>
                    均分 <b style={{ color: '#1677ff' }}>{ex.avgScore}</b> · 及格率 {ex.passRate}% · 最高 {ex.maxScore}分 · {ex.participantCount}人参考
                  </div>
                </div>
                <span style={{ color: '#8c98ad' }}>{isOpen ? <UpOutlined /> : <DownOutlined />}</span>
              </button>

              {isOpen && (
                <div style={{ borderTop: '1px solid #f1f4f9', padding: '12px 14px', background: '#fafcff' }}>
                  <div style={{ fontSize: 12, fontWeight: 700, color: '#4b5563', marginBottom: 8 }}>本场前三名学员</div>
                  {(ex.topStudents || []).map((st: any, i: number) => (
                    <div
                      key={st.userId}
                      onClick={() => nav(`/teacher-members/${st.userId}`)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '8px 10px',
                        borderRadius: 10,
                        background: '#fff',
                        border: '1px solid #eef2f7',
                        marginBottom: 6,
                        cursor: 'pointer'
                      }}
                    >
                      <span style={{ fontSize: 13 }}>
                        <b style={{ color: '#1677ff', marginRight: 6 }}>#{i + 1}</b>
                        {st.realName}（{st.studentNo}）
                      </span>
                      <span style={{ fontSize: 13, fontWeight: 700, color: '#059669' }}>
                        {st.score}分 <RightOutlined style={{ fontSize: 10, color: '#8c98ad' }} />
                      </span>
                    </div>
                  ))}
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
                    {ex.anomalyCount > 0 && (
                      <button
                        type="button"
                        className="kb-pill-btn soft"
                        onClick={() => {
                          setExamFilter(ex.examId);
                          setSectionTab('anomaly');
                        }}
                      >
                        查看本场异常 ({ex.anomalyCount})
                      </button>
                    )}
                    <button
                      type="button"
                      className="kb-pill-btn pri"
                      onClick={() => nav(`/leaderboard?examId=${encodeURIComponent(ex.examId)}`)}
                    >
                      完整榜单
                    </button>
                  </div>
                </div>
              )}
            </section>
          );
        })}

      {/* 2. 各周题库全班完成情况（点击展开详情） */}
      {sectionTab === 'bank' &&
        bankBreakdown.map((b) => {
          const isOpen = openKey === b.bankId;
          return (
            <section key={b.bankId} className="m-card" style={{ padding: 0, overflow: 'hidden' }}>
              <button
                type="button"
                onClick={() => setOpenKey(isOpen ? '' : b.bankId)}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  padding: 14,
                  border: 'none',
                  background: '#fff',
                  textAlign: 'left',
                  cursor: 'pointer'
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b style={{ fontSize: 14.5, color: '#111827' }}>{b.title}</b>
                  <div className="zm-track" style={{ margin: '8px 0 5px' }}>
                    <div className="zm-fill" style={{ width: `${b.completionRate}%` }} />
                  </div>
                  <div style={{ fontSize: 12, color: '#6b788e' }}>
                    全班完成率 <b style={{ color: '#1677ff' }}>{b.completionRate}%</b> · 平均正确率 {b.avgAccuracy}% · {b.activeStudents}/{b.totalStudents} 人已刷
                  </div>
                </div>
                <span style={{ color: '#8c98ad' }}>{isOpen ? <UpOutlined /> : <DownOutlined />}</span>
              </button>

              {isOpen && (
                <div style={{ borderTop: '1px solid #f1f4f9', padding: '10px 14px 12px', background: '#fafcff', fontSize: 12.5, color: '#4b5563' }}>
                  <div>题库总题量：<b>{b.questionCount} 道</b>（含单选、多选、判断、论述题）</div>
                  <div style={{ marginTop: 4 }}>归属课程：{b.courseName} · 章节：{b.chapterName}</div>
                  <div style={{ marginTop: 8, textAlign: 'right' }}>
                    <button type="button" className="kb-pill-btn soft" onClick={() => nav('/teacher-members')}>
                      去成员页查看个人进度 →
                    </button>
                  </div>
                </div>
              )}
            </section>
          );
        })}

      {/* 3. 科学分考试异常分析（下拉选择场次 + 点击看流程线详情） */}
      {sectionTab === 'anomaly' && (
        <>
          <div className="m-card" style={{ padding: '10px 12px' }}>
            <div style={{ fontSize: 12, fontWeight: 700, color: '#64748b', marginBottom: 6 }}>筛选考试场次</div>
            <MobileSelectSheet
              value={examFilter}
              onChange={(v) => setExamFilter(v)}
              placeholder="选择考试场次"
              title="筛选考试场次"
              ariaLabel="筛选考试场次"
              options={[
                {
                  value: 'ALL',
                  label: '全部考试',
                  desc: `共 ${anomExams.reduce((acc, e) => acc + (e.totalCount || 0), 0)} 例异常`
                },
                ...anomExams.map((ex) => ({
                  value: ex.id,
                  label: ex.title,
                  desc: `异常 ${ex.totalCount ?? 0} 例`
                }))
              ]}
            />
          </div>

          {anomError && (
            <PageError
              compact
              title="异常分析加载失败"
              description="重试可恢复当前筛选场次的异常数据"
              onRetry={() => setAnomReload((k) => k + 1)}
              style={{ marginBottom: 12 }}
            />
          )}

          {anomItems.map((it) => (
            <article
              key={it.id}
              className="kb-exam-item"
              style={{ cursor: 'pointer' }}
              onClick={() => setDetailItem(it)}
            >
              <div className="kb-exam-top">
                <span className={`kb-tag ${it.riskLevel === 'high' ? 'red' : 'orange'}`}>
                  <AlertFilled style={{ marginRight: 3 }} />
                  {it.riskLevel === 'high' ? '高风险' : '中风险'}
                </span>
                <h4 className="kb-exam-title">
                  {it.studentName}（{it.studentNo}）
                </h4>
                <span className="kb-tag blue">查看详情 ›</span>
              </div>
              <div className="kb-exam-meta">
                <span>{it.examTitle}</span>
                <span>{(it.flags || []).map((f: any) => f.label).join(' · ')}</span>
              </div>
            </article>
          ))}
        </>
      )}

      {/* 科学异常详情与处置流程线抽屉 */}
      <Drawer
        open={!!detailItem}
        onClose={() => setDetailItem(null)}
        placement="bottom"
        height="78vh"
        title={detailItem ? `${detailItem.studentName} · 异常行为详情` : ''}
        styles={{ body: { padding: '14px 16px 24px', background: '#f5f7fa' } }}
      >
        {detailItem && (
          <>
            <div className="m-card">
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>AI 异常行为结论</div>
              <div style={{ fontSize: 13, lineHeight: 1.6, color: '#7f1d1d', background: '#fef2f2', padding: '10px 12px', borderRadius: 10 }}>
                {detailItem.aiSummary}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginTop: 10, textAlign: 'center' }}>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#1677ff' }}>{detailItem.metrics?.durationSec}秒</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>作答用时</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#ef4444' }}>{detailItem.metrics?.switchCount}次</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>切屏次数</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#f97316' }}>{Math.round((detailItem.metrics?.sameOptionRatio || 0) * 100)}%</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>同选占比</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#111827' }}>{detailItem.metrics?.essayAvgLen}字</b>
                  <span style={{ fontSize: 12, color: '#6b788e' }}>论述均长</span>
                </div>
              </div>
            </div>

            <div className="m-card">
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 10 }}>异常处置流程线</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {(detailItem.timeline || []).map((t: any, i: number) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <span style={{ color: t.done ? '#10b981' : '#cbd5e1', fontSize: 16, marginTop: 1 }}>
                      {t.done ? <CheckCircleFilled /> : <ClockCircleOutlined />}
                    </span>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: t.done ? '#111827' : '#8c98ad' }}>{t.step}</div>
                      <div style={{ fontSize: 12, color: '#6b788e', marginTop: 2 }}>{t.desc}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="kb-pill-btn pri"
              style={{ width: '100%', height: 42, justifyContent: 'center', fontSize: 14 }}
              onClick={() => {
                setDetailItem(null);
                nav(`/teacher-members/${detailItem.studentId}`);
              }}
            >
              进入 {detailItem.studentName} 的个人主页 →
            </button>
          </>
        )}
      </Drawer>
    </>
  );
}
