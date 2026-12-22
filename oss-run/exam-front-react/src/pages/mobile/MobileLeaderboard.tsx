/**
 * 移动端全班排行榜（2026-12-18 改版）
 *
 * 信息顺序按“用户来榜单只想知道 4 件事”重排：
 * 1) 这是哪场考试 —— 顶部单行短标题（周次 · 章节/专题），点击打开底部抽屉看完整标题再切换，不再用会遮挡领奖台、会截断的下拉框；
 * 2) 我第几 —— 领奖台下方固定「我的战绩」（直接使用接口 myRank 的排名 / 得分 / 击败比例，并给分差引导）；未参加的学生看到「去考试」入口；
 * 3) 和前面差多少 —— 一句差距/领先文案；
 * 4) 别人怎么样 —— 领奖台只放前 3 名，列表从第 4 名开始（去掉与领奖台的重复）；末尾「本场概况」用现有 items 现算参考人数 / 均分 / 最高分 / 及格率。
 *
 * 状态：首屏加载骨架（PageLoading）；切换考试保留旧数据 + 顶部细进度条，并用请求序号防止快速切换的旧响应覆盖新结果；
 * 失败有重试；空榜有说明与下一步。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Avatar, Drawer } from 'antd';
import {
  CheckCircleFilled,
  CrownFilled,
  DownOutlined,
  ExclamationCircleOutlined,
  RightOutlined,
  TrophyOutlined
} from '@ant-design/icons';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDate, formatDateTime, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';

/** 列表头像的柔和底色，按姓名稳定取色，避免一屏全蓝难以辨认 */
const AVATAR_TONES = [
  { bg: '#e8f1ff', fg: '#1677ff' },
  { bg: '#e6f7f0', fg: '#0e9f6e' },
  { bg: '#f1ebff', fg: '#7c3aed' },
  { bg: '#ffefe3', fg: '#ea580c' },
  { bg: '#e6f6fb', fg: '#0891b2' },
  { bg: '#fdecef', fg: '#e11d48' }
];

function toneOf(name?: string) {
  const s = String(name || '');
  let sum = 0;
  for (let i = 0; i < s.length; i += 1) sum += s.charCodeAt(i);
  return AVATAR_TONES[sum % AVATAR_TONES.length];
}

function pad2(n: number) {
  return String(n).padStart(2, '0');
}

/** 用时统一 mm:ss（替代旧版会输出“17分0秒”的 fmtSec） */
function fmtClock(sec?: number | string | null) {
  if (sec === null || sec === undefined || sec === '') return '—';
  const n = Number(sec);
  if (Number.isNaN(n)) return '—';
  const s = Math.max(0, Math.round(n));
  return `${Math.floor(s / 60)}:${pad2(s % 60)}`;
}

function fmtAvg(n: number) {
  return String(Math.round(n * 10) / 10);
}

/**
 * 把考试标题拆成「周次 + 正文 + 短标题」，兼容现有两类命名：
 * - 第01周 Web安全周考（法律与授权边界） → 第01周 / 法律与授权边界
 * - 第01周 · 法律与授权边界题库 · 周五 20 分钟周考 → 第01周 / 法律与授权边界题库
 * 后端以后补 week / shortTitle / duration 等字段后，这里可优先读字段、再回退解析。
 */
function examParts(ex: any): { week: string; body: string; short: string } {
  const title = String(ex?.title || '').trim();
  const m = title.match(/第\s*0?(\d{1,2})\s*周/);
  const week = m ? `第${pad2(Number(m[1]))}周` : '';
  const body = title.replace(/^第\s*\d{1,2}\s*周[\s·\-—:：]*/, '').trim() || title;
  const paren = body.match(/[（(]([^（）()]+)[）)]/);
  let short = '';
  if (paren) {
    short = paren[1].trim();
  } else {
    short = body
      .replace(/[\s·\-—]*周[一二三四五六日天]\s*\d*\s*分钟.*$/, '')
      .replace(/[·\s]+$/, '')
      .trim();
  }
  return { week, body, short: short || body };
}

export default function MobileLeaderboard() {
  const { user } = useSession();
  const nav = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  /* 支持 /leaderboard?examId=xxx 直达指定考试榜单（教师端「完整榜单」带入当前场次） */
  const urlExamId = searchParams.get('examId') || '';

  const [examId, setExamId] = useState(urlExamId);
  const [board, setBoard] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const reqSeq = useRef(0);

  const load = useCallback((id: string) => {
    const seq = reqSeq.current + 1;
    reqSeq.current = seq;
    setLoading(true);
    setError('');
    const q = id ? `examId=${encodeURIComponent(id)}` : '';
    endpoints
      .v2Leaderboard(q)
      .then((b: any) => {
        if (seq !== reqSeq.current) return;
        setBoard(b || null);
      })
      .catch(() => {
        if (seq !== reqSeq.current) return;
        setError('榜单加载失败，请检查网络后重试');
      })
      .finally(() => {
        if (seq === reqSeq.current) setLoading(false);
      });
  }, []);

  /* 首次加载与 URL 场次变化时按 examId 精确拉取；未带 examId 时沿用接口默认场次 */
  useEffect(() => {
    setExamId(urlExamId);
    load(urlExamId);
  }, [load, urlExamId]);

  /* 服务端实时同步：有学员交卷 / 阅卷确认 / 发布新考试时榜单自动刷新 */
  useSyncRefresh(['exam.submitted', 'exam.graded', 'exam.ai_scored', 'exam.published'], () => load(examId));

  if (loading && !board) return <PageLoading tip="正在加载排行榜…" minHeight={280} />;

  if (error && !board) {
    return (
      <div className="lb-error-full" role="alert">
        <ExclamationCircleOutlined className="ic" />
        <div className="t">榜单加载失败</div>
        <div className="s">请检查网络后重试</div>
        <button type="button" className="lb-retry-btn" onClick={() => load(examId)}>
          重新加载
        </button>
      </div>
    );
  }

  const exams: any[] = board?.exams || [];
  const items: any[] = board?.items || [];
  const currentExam: any = board?.currentExam || null;
  const myRank: any = board?.myRank || null;

  const roles: string[] = user?.roles || [];
  const isStudentRole = roles.includes('student');
  const canParticipate = isStudentRole || roles.includes('admin');
  const isCurrentUser = (p: any) =>
    !!p &&
    (p.userId === (user?.userId || (user as any)?.id) ||
      (!!user?.studentNo && p.studentNo === user.studentNo));

  const meRow = items.find((p) => isCurrentUser(p)) || null;
  const me = meRow
    ? {
        rank: Number(myRank?.rank ?? meRow.rank),
        score: meRow.score,
        durationSec: myRank?.durationSec ?? meRow.durationSec,
        passed: meRow.passed,
        beatPercent:
          myRank?.beatPercent ??
          (items.length > 1 ? Math.round(((items.length - meRow.rank) / (items.length - 1)) * 100) : 100)
      }
    : null;

  /* 一句差距 / 领先引导 */
  let tip: ReactNode = null;
  if (me && meRow) {
    if (me.rank === 1) {
      const second = items.find((p) => p !== meRow && Number(p.rank) === 2);
      if (second) {
        const gap = Math.max(0, Number(me.score) - Number(second.score));
        tip = (
          <>
            你目前排在榜首，领先第 2 名 <b>{formatScore(gap)} 分</b>，继续保持！
          </>
        );
      } else {
        tip = <>你是本场唯一交卷的同学，太棒了！</>;
      }
    } else {
      const prev = [...items].reverse().find((p) => Number(p.rank) < me.rank);
      if (prev) {
        const gap = Number(prev.score) - Number(me.score);
        tip =
          gap <= 0 ? (
            <>你与第 {prev.rank} 名同分，用时更短即可反超（同分按用时排序）</>
          ) : (
            <>
              距离第 {prev.rank} 名 <b>{prev.realName}</b> 还差 <b>{formatScore(gap)} 分</b>，加油！
            </>
          );
      } else {
        tip = <>继续加油，下一次会更好！</>;
      }
    }
  }

  const curParts = examParts(currentExam || {});
  const heroTitle = currentExam
    ? [curParts.week, curParts.short].filter(Boolean).join(' · ')
    : '暂无考试';

  const metaParts: string[] = [];
  if (currentExam) {
    if (currentExam.duration) metaParts.push(`限时 ${currentExam.duration} 分钟`);
    if (currentExam.totalScore) metaParts.push(`满分 ${formatScore(currentExam.totalScore)} 分`);
    if (currentExam.passLine) metaParts.push(`及格 ${currentExam.passLine} 分`);
    if (metaParts.length === 0) {
      if (currentExam.endAt) metaParts.push(`截止 ${formatDateTime(currentExam.endAt)}`);
      metaParts.push('同分按用时排序');
    }
  }

  const top3 = items.slice(0, 3);
  const restItems = items.filter((p) => Number(p.rank) > 3);

  const openSheet = () => {
    if (!currentExam) return;
    setSheetOpen(true);
  };

  const pickExam = (id: string) => {
    setSheetOpen(false);
    if (id === currentExam?.id && !loading) return;
    setExamId(id);
    if (id === urlExamId) {
      load(id);
    } else {
      /* 切换场次同步写回地址栏，刷新/返回仍停留在同一场考试榜单 */
      setSearchParams({ examId: id }, { replace: true });
    }
  };

  return (
    <div className="lb-page">
      {loading && <div className="lb-progress" aria-hidden="true" />}
      <div className={`lb-body${loading ? ' is-loading' : ''}`} aria-busy={loading}>
        {error && board && (
          <div className="lb-error-bar" role="alert">
            <span>
              <ExclamationCircleOutlined /> {error}
            </span>
            <button type="button" onClick={() => load(examId || currentExam?.id || '')}>
              重试
            </button>
          </div>
        )}

        {/* 领奖台 */}
        <section className="lb-hero">
          <div className="lb-hero-top">
            <button
              type="button"
              className="lb-exam-trigger"
              onClick={openSheet}
              disabled={!currentExam}
              aria-label="切换考试"
            >
              <span className="lb-et-main">
                <span className="lb-et-eyebrow">点击切换考试</span>
                <span className="lb-et-title" title={currentExam?.title || undefined}>
                  {heroTitle}
                </span>
              </span>
              <span className="lb-et-arrow">
                <DownOutlined />
              </span>
            </button>
            {currentExam && <span className="lb-count-pill">{items.length} 人已交卷</span>}
          </div>

          {metaParts.length > 0 && (
            <div className="lb-hero-meta">
              {metaParts.map((t, i) => (
                <span key={t}>
                  {i > 0 && <i className="lb-dot" />}
                  {t}
                </span>
              ))}
            </div>
          )}

          {top3.length > 0 ? (
            <div className="lb-podium">
              {[top3[1], top3[0], top3[2]].map((p, idx) => {
                if (!p) return <div key={`holder-${idx}`} />;
                const isFirst = Number(p.rank) === 1;
                const isMe = isCurrentUser(p);
                const medalCls = Number(p.rank) === 1 ? 'm1' : Number(p.rank) === 2 ? 'm2' : 'm3';
                return (
                  <div
                    key={p.userId || p.studentNo || idx}
                    className={`lb-pod${isFirst ? ' first' : ''}${isMe ? ' me' : ''}`}
                  >
                    {isFirst && (
                      <div className="lb-pod-crown">
                        <CrownFilled />
                      </div>
                    )}
                    <div className="lb-pod-ava">
                      <Avatar
                        size={isFirst ? 54 : 44}
                        src={p.avatarUrl || undefined}
                        style={{
                          background: isMe ? '#f97316' : 'rgba(255, 255, 255, 0.92)',
                          color: isMe ? '#ffffff' : '#0f5fd6',
                          fontWeight: 800,
                          fontSize: isFirst ? 19 : 16
                        }}
                      >
                        {String(p.realName || '学').slice(0, 1)}
                      </Avatar>
                      <span className={`lb-medal ${medalCls}`}>{p.rank}</span>
                    </div>
                    <div className="lb-pod-name">
                      <span className="nm">{p.realName}</span>
                      {isMe && <span className="lb-me-pill">我</span>}
                    </div>
                    <div className="lb-pod-score">
                      {formatScore(p.score)}
                      <small>分</small>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="lb-pod-empty">
              <div className="ic">
                <TrophyOutlined />
              </div>
              <div className="t">{currentExam ? '本场考试还没有人交卷' : '暂无可查看的考试'}</div>
              <div className="s">
                {currentExam ? '完成考试后，你的成绩会出现在这里' : '老师发布考试后，这里会显示班级榜单'}
              </div>
            </div>
          )}
        </section>

        {/* 我的战绩：只有可参加考试的角色才展示；教师只看班级榜单，不出现“未参加/去考试”噪声 */}
        {canParticipate &&
          currentExam &&
          (me ? (
            <section className="m-card lb-card lb-me-card">
              <div className="lb-me-hd">
                <span className="lb-me-hd-l">
                  <span className="lb-me-title">我的战绩</span>
                  {me.passed === false && <span className="lb-fail-tag">未及格</span>}
                </span>
                {isStudentRole && (
                  <button type="button" className="lb-me-link" onClick={() => nav('/reports')}>
                    历史评分报告 <RightOutlined />
                  </button>
                )}
              </div>
              <div className="lb-me-stats">
                <div className="lb-me-stat">
                  <div className="lb-stat-v">
                    第 <b>{me.rank}</b> 名
                  </div>
                  <div className="lb-stat-l">共 {items.length} 人参考</div>
                </div>
                <div className="lb-me-stat">
                  <div className="lb-stat-v">
                    {formatScore(me.score)}
                    <em>分</em>
                  </div>
                  <div className="lb-stat-l">用时 {fmtClock(me.durationSec)}</div>
                </div>
                <div className="lb-me-stat">
                  <div className="lb-stat-v">
                    {me.beatPercent}
                    <em>%</em>
                  </div>
                  <div className="lb-stat-l">超过全班同学</div>
                </div>
              </div>
              {tip && <div className="lb-me-tip">{tip}</div>}
            </section>
          ) : (
            <section className="m-card lb-card lb-me-card">
              <div className="lb-me-hd">
                <span className="lb-me-title">我的战绩</span>
                <span className="lb-opt-my none" style={{ marginTop: 0 }}>
                  未参加
                </span>
              </div>
              <div className="lb-me-empty-row">
                <div className="txt">
                  <div className="lb-me-empty-t">你还没有参加本场考试</div>
                  <div className="lb-me-empty-s">交卷后即可看到自己的班级排名与击败比例</div>
                </div>
                <button
                  type="button"
                  className="lb-btn-pri"
                  onClick={() => nav(`/exam/${currentExam.id}`)}
                >
                  去考试
                </button>
              </div>
            </section>
          ))}

        {/* 完整榜单：前 3 名已在领奖台，这里从第 4 名开始 */}
        {restItems.length > 0 && (
          <section className="m-card lb-card lb-list-card">
            <div className="lb-list-hd">
              <h3>完整榜单</h3>
              <span className="hint">前 3 名见领奖台 · 同分按用时排序</span>
            </div>
            {restItems.map((p) => {
              const isMe = isCurrentUser(p);
              const tone = toneOf(p.realName);
              const failed = p.passed === false;
              return (
                <div key={p.userId || p.studentNo} className={`lb-rank-row${isMe ? ' is-me' : ''}`}>
                  <span className="lb-row-no">{p.rank}</span>
                  <Avatar
                    size={40}
                    src={p.avatarUrl || undefined}
                    className="lb-row-ava"
                    style={{ background: tone.bg, color: tone.fg, fontWeight: 800 }}
                  >
                    {String(p.realName || '学').slice(0, 1)}
                  </Avatar>
                  <div className="lb-row-who">
                    <div className="lb-row-name">
                      <b>{p.realName}</b>
                      {isMe && <span className="lb-me-tag">我</span>}
                      {failed && <span className="lb-fail-tag">未及格</span>}
                    </div>
                    <div className="lb-row-sub">用时 {fmtClock(p.durationSec)}</div>
                  </div>
                  <div className="lb-row-score">
                    <b>{formatScore(p.score)}</b>
                    <small>分</small>
                  </div>
                </div>
              );
            })}
          </section>
        )}

        {/* 本场概况：用现有 items 现算，填满小班榜单的底部留白 */}
        {items.length > 0 &&
          (() => {
            const total = items.length;
            const sum = items.reduce((acc, p) => acc + (Number(p.score) || 0), 0);
            const avg = fmtAvg(sum / total);
            const top = items[0]?.score;
            const hasPassed = items.some((p) => typeof p.passed === 'boolean');
            const passRate = hasPassed
              ? Math.round((items.filter((p) => p.passed === true).length / total) * 100)
              : null;
            return (
              <section className="m-card lb-card lb-summary">
                <h3>本场概况</h3>
                <div className="lb-sum-grid">
                  <div className="lb-sum-i">
                    <div className="lb-sum-v">
                      {total}
                      <small>人</small>
                    </div>
                    <div className="lb-sum-l">参考人数</div>
                  </div>
                  <div className="lb-sum-i">
                    <div className="lb-sum-v">{avg}</div>
                    <div className="lb-sum-l">平均分</div>
                  </div>
                  <div className="lb-sum-i">
                    <div className="lb-sum-v">{formatScore(top)}</div>
                    <div className="lb-sum-l">最高分</div>
                  </div>
                  <div className="lb-sum-i">
                    <div className="lb-sum-v">
                      {passRate === null ? (
                        '—'
                      ) : (
                        <>
                          {passRate}
                          <small>%</small>
                        </>
                      )}
                    </div>
                    <div className="lb-sum-l">及格率</div>
                  </div>
                </div>
              </section>
            );
          })()}
      </div>

      {/* 考试切换抽屉 */}
      <Drawer
        title="选择考试"
        placement="bottom"
        height="auto"
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        rootClassName="lb-sheet-root"
      >
        <div className="lb-sheet-sub">共 {exams.length} 场考试 · 点击切换榜单</div>
        <div className="lb-sheet-list">
          {exams.length === 0 ? (
            <div className="lb-sheet-empty">暂无可切换的考试</div>
          ) : (
            exams.map((ex) => {
              const p = examParts(ex);
              const cur = ex.id === currentExam?.id;
              const meta = [
                ex.courseName,
                typeof ex.participantCount === 'number' ? `${ex.participantCount} 人已交卷` : '',
                ex.endAt ? `截止 ${formatDateTime(ex.endAt)}` : ex.date ? formatDate(ex.date) : ''
              ]
                .filter(Boolean)
                .join(' · ');
              return (
                <button
                  key={ex.id}
                  type="button"
                  className={`lb-opt${cur ? ' is-cur' : ''}`}
                  aria-current={cur ? 'true' : undefined}
                  onClick={() => pickExam(ex.id)}
                >
                  {p.week ? <span className="lb-opt-week">{p.week}</span> : null}
                  <span className="lb-opt-main">
                    <span className="lb-opt-title">{p.body}</span>
                    {meta && <span className="lb-opt-meta">{meta}</span>}
                    {cur && me && (
                      <span className="lb-opt-my">
                        我的成绩 {formatScore(me.score)} 分 · 第 {me.rank} 名
                      </span>
                    )}
                    {cur && !me && canParticipate && <span className="lb-opt-my none">未参加</span>}
                  </span>
                  <span className={`lb-opt-check${cur ? '' : ' ghost'}`}>
                    {cur ? <CheckCircleFilled /> : <RightOutlined />}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </Drawer>
    </div>
  );
}
