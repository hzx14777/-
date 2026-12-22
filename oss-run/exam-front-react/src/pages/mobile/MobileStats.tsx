/**
 * 移动端分析看板（考试管理 → 看板）
 *
 * 与 PC 版共用 /api/v1/stats/:examId，统计口径（双达标、及格线、知识点组阈值）完全一致。
 * PC 用柱状图 + 双表格，移动端改为：
 * 「KPI 网格 → 成绩分布（横向条 + 及格线标注）→ 知识点组达标条 → 题目质量 → 学员成绩」。
 */
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeftOutlined } from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatPercent, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';

const PAGE = 10;

export default function MobileStats() {
  const { examId } = useParams();
  const nav = useNavigate();
  const [d, setD] = useState<any>(null);
  const [qLimit, setQLimit] = useState(PAGE);
  const [uLimit, setULimit] = useState(PAGE);

  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!examId) return;
    let alive = true;
    setLoadError(false);
    endpoints
      .stats(examId)
      .then((r) => {
        if (alive) setD(r);
      })
      .catch(() => {
        if (alive) setLoadError(true);
      });
    return () => {
      alive = false;
    };
  }, [examId, reloadKey]);

  /* 服务端实时同步：学员交卷 / 阅卷确认 → 成绩分布与统计自动刷新 */
  useSyncRefresh(['exam.submitted', 'exam.graded', 'exam.ai_scored'], () => setReloadKey((k) => k + 1));

  const buckets = d?.buckets || [];
  const passLine = Number(d?.summary?.passLine ?? 0);
  /** 及格线所处的桶下标：与 PC 相同的定位方式（桶上界首次 ≥ 及格线），桶数量固定，直接算即可 */
  const passIdx = buckets.findIndex((b: any) => {
    const nums = String(b.label).match(/\d+/g);
    if (!nums) return false;
    return Number(nums[nums.length - 1]) >= passLine;
  });

  const maxCount = Math.max(1, ...buckets.map((b: any) => b.count));

  if (!d) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="成绩统计加载失败"
            description="请检查网络连接后重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在统计成绩…" minHeight={320} />;
  }

  const s = d.summary || {};
  const groups = d.groups || [];
  const questions = d.questions || [];
  const users = d.users || [];
  const groupPass = groups.filter((g: any) => (g.avgRate || 0) >= (g.threshold || 0)).length;

  return (
    <div className="m-st-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>分析看板</h2>
          <span>{d.exam?.title || '本场考试'}</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="返回考试管理" onClick={() => nav('/manage')}>
          <ArrowLeftOutlined />
        </button>
      </div>

      <div className="m-sc-stats">
        <div className="m-sc-stat">
          <span>参考人数</span>
          <b>
            {s.attendees ?? 0}
            <i>人 · 作答 {users.length} 人</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>平均分</span>
          <b>
            {formatScore(s.avg)}
            <i>及格线 {formatScore(s.passLine)}</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>中位数</span>
          <b>{formatScore(s.median)}</b>
        </div>
        <div className="m-sc-stat">
          <span>双达标通过率</span>
          <b>
            {formatPercent(s.passRate)}
            <i>{Math.round((s.passRate || 0) * (s.attendees || 0))} 人通过</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>优秀率 ≥85</span>
          <b>{formatPercent(s.excellentRate)}</b>
        </div>
        <div className="m-sc-stat">
          <span>最高 / 最低</span>
          <b>
            {formatScore(s.max)} / {formatScore(s.min)}
          </b>
        </div>
      </div>

      <div className="m-card">
        <div className="m-card-title">
          成绩分布 <span className="m-sub">及格线 {formatScore(s.passLine)} 分</span>
        </div>
        {buckets.length === 0 && <p className="m-hint">暂无成绩数据</p>}
        {buckets.map((b: any, i: number) => {
          const w = Math.round((b.count / maxCount) * 100);
          const fail = passIdx >= 0 && i < passIdx;
          return (
            <div className={`m-st-bucket${fail ? ' fail' : ''}`} key={b.label}>
              <span className="lb">{b.label}</span>
              <span className="track">
                <i style={{ width: `${w}%` }} />
              </span>
              <span className="num">{b.count}</span>
            </div>
          );
        })}
        {passIdx >= 0 && (
          <p className="m-hint">
            及格线 {formatScore(s.passLine)} 分落在「{buckets[passIdx]?.label}」分段：
            低于及格线 {passIdx} 段（浅色条），达标 {buckets.length - passIdx} 段。
          </p>
        )}
      </div>

      <div className="m-card">
        <div className="m-card-title">
          知识点组得分率 <span className="m-sub">虚线为达标阈值</span>
        </div>
        {groups.length === 0 && <p className="m-hint">本场考试未设置知识点组</p>}
        {groups.map((g: any) => {
          const rate = Math.min(100, Math.round((g.avgRate || 0) * 100));
          const th = Math.round((g.threshold || 0) * 100);
          const ok = (g.avgRate || 0) >= (g.threshold || 0);
          return (
            <div className="m-kp-row" key={g.id}>
              <div className="m-kp-head">
                <b>{g.name}</b>
                <span className="m-badge" style={{ background: 'transparent', padding: 0, color: ok ? 'var(--yj-ok)' : 'var(--yj-warn)' }}>
                  {rate}% · ≥{th}%
                </span>
              </div>
              <div className="m-bar" style={{ ['--m-bar-c' as any]: ok ? 'var(--yj-ok)' : 'var(--yj-warn)' }}>
                <i style={{ width: `${rate}%` }} />
              </div>
            </div>
          );
        })}
        {groups.length > 0 && (
          <p className="m-hint">达标组 {groupPass} / {groups.length}</p>
        )}
      </div>

      <div className="m-card">
        <div className="m-card-title">
          题目质量 <span className="m-sub">按正确率升序，优先调整过易/过难</span>
        </div>
        {questions.length === 0 && <p className="m-hint">暂无作答数据</p>}
        {questions.slice(0, qLimit).map((q: any) => {
          const p = Math.round((q.correctRate || 0) * 100);
          return (
            <div className="m-st-q" key={q.qid}>
              <div className="m-st-q-top">
                <span className="stem">{q.stem}</span>
                <span className={`m-badge ${p < 40 ? 'bad' : p > 90 ? 'warn' : 'pri'}`}>{p}%</span>
              </div>
              <div className="m-st-q-foot">
                <span>{q.group || '未分组'}</span>
                <span>作答 {q.answered}</span>
                {q.flag && <span className={`m-badge ${q.flag === '过易' ? 'warn' : 'bad'}`}>{q.flag}</span>}
              </div>
            </div>
          );
        })}
        {questions.length > qLimit && (
          <button type="button" className="m-mg-link" onClick={() => setQLimit(qLimit + PAGE)}>
            展开更多（{Math.min(qLimit, questions.length)}/{questions.length}）
          </button>
        )}
      </div>

      <div className="m-card">
        <div className="m-card-title">
          学员成绩 <span className="m-sub">按最高分排序，聚合历次</span>
        </div>
        {users.length === 0 && <p className="m-hint">暂无学员成绩</p>}
        {users.slice(0, uLimit).map((u: any) => (
          <div className="m-st-user" key={u.userId}>
            <span className="name">{u.name}</span>
            <span className="sc">{formatScore(u.score)}</span>
            <span className={`m-badge ${u.dualPass ? 'ok' : 'bad'}`}>{u.dualPass ? '双达标' : '未达标'}</span>
            <span className="m-hint">{u.attempts} 次 · {u.events} 事件</span>
          </div>
        ))}
        {users.length > uLimit && (
          <button type="button" className="m-mg-link" onClick={() => setULimit(uLimit + PAGE)}>
            展开更多（{Math.min(uLimit, users.length)}/{users.length}）
          </button>
        )}
      </div>

      {users.length === 0 && questions.length === 0 && <PageEmpty description="本场考试暂无作答数据" />}
    </div>
  );
}
