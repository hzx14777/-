/**
 * 移动端成绩中心（教师/管理员）
 *
 * 与 PC 版共用 /api/v1/teacher/scores 与 /teacher/scores/:id 同一份数据与判定字段，
 * 差异只在信息密度：PC 是多栏表格 + 侧边抽屉，移动端收敛为
 * 「统计卡 + 筛选 + 成绩卡列表 + 底部详情面板」。
 *
 * 平台对接展示（流程条 / 同步记录 / 推送按钮 / 同步状态）已按需求下线，移动端同样不呈现。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, Drawer } from 'antd';
import {
  CheckCircleFilled,
  CloseCircleFilled,
  ReloadOutlined,
  RightOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDateTime, formatPercent, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';

const LEVEL_TEXT: Record<string, string> = { excellent: '优秀', qualified: '合格', none: '未达标' };
const TYPE_TEXT: Record<string, string> = { single: '单选', multiple: '多选', judge: '判断', blank: '填空', essay: '简答' };
const PASS_FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'true', label: '双达标' },
  { key: 'false', label: '未达标' }
] as const;
const PAGE_SIZE = 20;

export default function MobileScores() {
  const [rows, setRows] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [examId, setExamId] = useState('');
  const [passed, setPassed] = useState<string>('all');
  const [exams, setExams] = useState<any[]>([]);
  const [examsError, setExamsError] = useState(false);
  const [examsReload, setExamsReload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const [detail, setDetail] = useState<any>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  const [lastDetailId, setLastDetailId] = useState('');

  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (examId) p.set('examId', examId);
    if (passed !== 'all') p.set('passed', passed);
    p.set('page', String(page));
    p.set('pageSize', String(PAGE_SIZE));
    return p.toString();
  }, [examId, passed, page]);

  const load = useCallback(() => {
    setLoading(true);
    setError(false);
    endpoints
      .teacherScores(query)
      .then((r: any) => {
        setRows((prev) => (page > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setSummary(r.summary || null);
        setTotal(r.total || 0);
      })
      .catch(() => setError(true))
      .finally(() => setLoading(false));
  }, [query, page]);

  useEffect(() => {
    load();
  }, [load]);

  /* 服务端实时同步：学员交卷 / AI 评分完成 / 阅卷确认 → 成绩中心列表自动刷新 */
  useSyncRefresh(['exam.submitted', 'exam.graded', 'exam.ai_scored'], () => load(), 500);

  useEffect(() => {
    let alive = true;
    setExamsError(false);
    endpoints
      .exams(1, 100)
      .then((r: any) => {
        if (alive) setExams(r.items || []);
      })
      .catch(() => {
        if (alive) setExamsError(true);
      });
    return () => {
      alive = false;
    };
  }, [examsReload]);

  const changeExam = (v?: string) => {
    setExamId(v || '');
    setPage(1);
  };
  const changePassed = (v: string) => {
    setPassed(v);
    setPage(1);
  };

  const openDetail = (attemptId: string) => {
    setLastDetailId(attemptId);
    setDetail(null);
    setDetailError(false);
    setDetailLoading(true);
    setDetailOpen(true);
    endpoints
      .teacherScore(attemptId)
      .then(setDetail)
      .catch(() => setDetailError(true))
      .finally(() => setDetailLoading(false));
  };

  const examOptions = [
    { value: '', label: '全部考试', desc: `共 ${exams.length} 场已发布考试` },
    ...exams.map((e: any) => ({
      value: e.id,
      label: e.title,
      desc: e.courseName ? `${e.courseName}` : undefined
    }))
  ];

  const s = summary || {};
  const d = detail;

  return (
    <div className="m-sc-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>成绩中心</h2>
          <span>交卷并阅卷后自动汇总</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="刷新" onClick={load} disabled={loading}>
          <ReloadOutlined spin={loading} />
        </button>
      </div>

      <div className="m-sc-stats">
        <div className="m-sc-stat">
          <span>已出分答卷</span>
          <b>
            {s.attempts || 0}
            <i>份 · 覆盖 {s.students || 0} 人</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>平均分</span>
          <b>
            {formatScore(s.avg)}
            <i>中位数 {formatScore(s.median)}</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>最高 / 最低</span>
          <b>
            {formatScore(s.max)} / {formatScore(s.min)}
          </b>
        </div>
        <div className="m-sc-stat">
          <span>双达标通过率</span>
          <b>
            {formatPercent(s.passRate)}
            <i>优秀率 {formatPercent(s.excellentRate)}</i>
          </b>
        </div>
      </div>

      <MobileSelectSheet
        className="m-sc-select"
        value={examId}
        onChange={(v) => changeExam(v)}
        placeholder="全部考试"
        title="筛选考试"
        ariaLabel="筛选考试场次"
        options={examOptions}
      />
      {examsError && (
        <PageError
          compact
          title="考试列表加载失败"
          description="当前只能查看全部考试，重试后可筛选场次"
          onRetry={() => setExamsReload((k) => k + 1)}
          style={{ marginBottom: 10 }}
        />
      )}

      <div className="m-chips">
        {PASS_FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            className={`m-chip${passed === f.key ? ' on' : ''}`}
            onClick={() => changePassed(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {loading && rows.length === 0 && <PageLoading tip="正在加载成绩…" minHeight={220} />}
      {error && rows.length === 0 && (
        <PageError
          title="成绩列表加载失败"
          description="请检查网络后重试，已有成绩不会丢失"
          onRetry={load}
          style={{ marginBottom: 0 }}
        />
      )}
      {!loading && !error && rows.length === 0 && (
        <PageEmpty description="暂无已生效成绩，交卷并完成阅卷后会出现在这里" />
      )}

      {rows.map((r: any) => (
        <button type="button" className="m-sc-row" key={r.attemptId} onClick={() => openDetail(r.attemptId)}>
          <span className="m-sc-top">
            <span className="m-sc-name">{r.realName || '-'}</span>
            <span className="m-sc-no">{r.studentNo || r.userAccount || r.userId}</span>
            <span className="m-sc-score">
              {formatScore(r.totalScore)}
              <i>/ {formatScore(r.fullScore)}</i>
            </span>
          </span>
          <span className="m-sc-mid">
            <span className="m-sc-exam">
              {r.examTitle}
              {r.courseName ? ` · ${r.courseName}` : ''}
            </span>
            <span className={`m-badge ${r.dualPass ? 'ok' : 'bad'}`}>{r.dualPass ? '双达标' : '未达标'}</span>
          </span>
          <span className="m-sc-foot">
            <span>{formatDateTime(r.submittedAt)}</span>
            {r.level && (
              <span className={`m-badge ${r.level === 'excellent' ? 'gold' : r.level === 'qualified' ? 'ok' : 'bad'}`}>
                {LEVEL_TEXT[r.level] || r.level}
              </span>
            )}
            <RightOutlined />
          </span>
        </button>
      ))}

      {rows.length > 0 && rows.length < total && (
        <div className="m-sc-more">
          <Button block loading={loading} onClick={() => setPage(page + 1)}>
            加载更多（{rows.length}/{total}）
          </Button>
        </div>
      )}

      <Drawer
        title="成绩详情"
        placement="bottom"
        height="86%"
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '0 14px 24px' } }}
        destroyOnClose
      >
        {detailLoading && <PageLoading tip="正在加载成绩…" minHeight={220} />}

        {detailError && !detailLoading && (
          <PageError
            title="成绩详情加载失败"
            description="请检查网络后重试"
            onRetry={() => detailOpen && openDetail(lastDetailId)}
            style={{ marginTop: 14 }}
          />
        )}

        {d && (
          <div>
            <div className="m-sc-dhead">
              <div>
                <b>{d.student.realName}</b>
                <span>{d.student.studentNo || d.student.account || d.student.userId}</span>
              </div>
              <span className={`m-badge ${d.score.dualPass ? 'ok' : 'bad'}`}>
                {d.score.dualPass ? '双达标通过' : '未达标'}
              </span>
            </div>
            <p className="m-hint">
              {d.exam.examTitle} · {d.exam.courseName || '-'} · 交卷 {formatDateTime(d.behavior.submittedAt)}
              {d.behavior.durationMin ? ` · 用时 ${d.behavior.durationMin} 分钟` : ''}
            </p>

            <div className="m-sc-metrics">
              <div>
                <span>总分</span>
                <b>
                  {formatScore(d.score.totalScore)}
                  <i>/{formatScore(d.score.fullScore)}</i>
                </b>
              </div>
              <div>
                <span>客观题</span>
                <b>{formatScore(d.score.objectiveScore)}</b>
              </div>
              <div>
                <span>主观题</span>
                <b>{formatScore(d.score.essayScore)}</b>
              </div>
              <div>
                <span>及格线</span>
                <b>{formatScore(d.score.passLine)}</b>
              </div>
            </div>

            {(d.score.groups || []).length > 0 && (
              <div className="m-card">
                <div className="m-card-title">
                  分组得分 <span className="m-sub">每组均达阈值才算双达标</span>
                </div>
                {(d.score.groups || []).map((g: any) => {
                  const rate = Math.min(100, Math.round((g.rate || 0) * 100));
                  const th = Math.round((g.threshold || 0) * 100);
                  return (
                    <div className="m-kp-row" key={g.id}>
                      <div className="m-kp-head">
                        {g.passed ? (
                          <CheckCircleFilled style={{ color: '#0F9D76' }} />
                        ) : (
                          <CloseCircleFilled style={{ color: '#D4380D' }} />
                        )}
                        <b>{g.name}</b>
                        <span className="m-badge" style={{ background: 'transparent', padding: 0, color: g.passed ? '#0F9D76' : '#C2761B' }}>
                          {formatScore(g.score)} / {formatScore(g.full)} · ≥{th}%
                        </span>
                      </div>
                      <div className="m-bar" style={{ ['--m-bar-c' as any]: g.passed ? '#0F9D76' : '#C2761B' }}>
                        <i style={{ width: `${rate}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="m-card">
              <div className="m-card-title">
                逐题得分 <span className="m-sub">{(d.questions || []).length} 题</span>
              </div>
              {(d.questions || []).length === 0 && <p className="m-hint">该答卷没有逐题得分记录。</p>}
              {(d.questions || []).map((q: any, i: number) => {
                const tone = q.type === 'essay' ? '' : q.correct ? 'ok' : Number(q.awarded) > 0 ? 'warn' : 'bad';
                const resultText = q.type === 'essay'
                  ? '已评阅'
                  : q.correct
                    ? '正确'
                    : q.level === 'partial'
                      ? '部分得分'
                      : q.answered
                        ? '错误'
                        : '未作答';
                return (
                  <div className="m-sc-q" key={q.qid}>
                    <span className="m-sc-q-top">
                      <span className="idx">{String(i + 1).padStart(2, '0')}</span>
                      <span className="stem">{q.stem}</span>
                      <span className="sc">
                        <b>{formatScore(q.awarded)}</b>
                        <i>/{formatScore(q.full)}</i>
                      </span>
                    </span>
                    <span className="m-sc-q-foot">
                      <span>{TYPE_TEXT[q.type] || q.type}</span>
                      {q.groupName && <span>{q.groupName}</span>}
                      <span className={`m-badge ${tone}`}>{resultText}</span>
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
