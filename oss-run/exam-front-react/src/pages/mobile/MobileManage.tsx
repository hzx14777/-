/**
 * 移动端考试管理（试卷库 + 考试上下架）
 *
 * 与 PC 版共用 /api/v1/papers、/api/v1/exams、/api/v1/exams/:id/status 同一份数据与同一个操作，
 * 差异只在信息密度：PC 是双页签多栏表格，移动端收敛为
 * 「统计 + 页签 chips + 状态筛选 + 卡片列表 + 卡片内操作」。
 *
 * 教师端与 PC 一致：隐藏「去文档库组卷」「考试发布」入口，只保留查看与上下架。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App as AntApp, Input } from 'antd';
import {
  EditOutlined,
  FundOutlined,
  ReloadOutlined,
  SearchOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDateTime, formatDateTimeRange, formatDuration, formatPercent, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import StatusBadge from './MobileBadge';

const PAPER_STATUS = [
  ['all', '全部'],
  ['published', '已发布'],
  ['draft', '草稿'],
  ['archived', '已归档']
] as const;
const EXAM_STATUS = [
  ['all', '全部'],
  ['published', '已发布'],
  ['archived', '已下架']
] as const;

export default function MobileManage() {
  const { user } = useSession();
  const isTeacher = (user?.roles || []).includes('teacher');
  const nav = useNavigate();
  const { message: msg, modal } = AntApp.useApp();

  const [papers, setPapers] = useState<any[]>([]);
  const [exams, setExams] = useState<any[]>([]);
  const [tab, setTab] = useState<'papers' | 'exams'>('papers');
  const [pKw, setPKw] = useState('');
  const [pStatus, setPStatus] = useState<string>('all');
  const [eKw, setEKw] = useState('');
  const [eStatus, setEStatus] = useState<string>('all');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setLoadError(false);
    Promise.all([
      endpoints
        .papers(1, 200)
        .then((r: any) => setPapers(r.items || []))
        .catch(() => setLoadError(true)),
      endpoints
        .exams(1, 200)
        .then((r: any) => setExams(r.items || []))
        .catch(() => setLoadError(true))
    ]).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  /* 服务端实时同步：其他管理员发布/下架考试、学员交卷后 → 考试管理列表自动刷新 */
  useSyncRefresh(['exam.published', 'exam.status', 'exam.submitted', 'exam.graded'], () => load());

  const stats = useMemo(() => {
    const published = exams.filter((e) => e.status === 'published').length;
    const archived = exams.filter((e) => e.status === 'archived').length;
    const rates = papers.map((p) => Number(p.passRate)).filter((n) => !Number.isNaN(n));
    const avg = rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
    return { papers: papers.length, published, archived, avg };
  }, [papers, exams]);

  const paperRows = useMemo(() => {
    const s = pKw.trim().toLowerCase();
    return papers.filter((p) => {
      if (pStatus !== 'all' && (p.status || '') !== pStatus) return false;
      if (s && !`${p.title} ${p.courseName || ''}`.toLowerCase().includes(s)) return false;
      return true;
    });
  }, [papers, pKw, pStatus]);

  const examRows = useMemo(() => {
    const s = eKw.trim().toLowerCase();
    return exams.filter((e) => {
      if (eStatus !== 'all' && (e.status || '') !== eStatus) return false;
      if (s && !String(e.title).toLowerCase().includes(s)) return false;
      return true;
    });
  }, [exams, eKw, eStatus]);

  /** 上下架影响学生可见性，与 PC 一致走二次确认 */
  const toggle = (e: any) => {
    const offline = e.status === 'published';
    modal.confirm({
      title: offline ? '下架考试' : '发布考试',
      content: offline
        ? `下架后学生将无法在考试大厅看到「${e.title}」，已提交的答卷不受影响。`
        : `发布后「${e.title}」将立即出现在学生考试大厅。`,
      okText: offline ? '确认下架' : '确认发布',
      cancelText: '取消',
      okButtonProps: { danger: offline },
      onOk: async () => {
        await endpoints.setExamStatus(e.id, offline ? 'archived' : 'published');
        msg.success(offline ? '已下架' : '已发布');
        load();
      }
    });
  };

  return (
    <div className="m-mg-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>考试管理</h2>
          <span>试卷库与考试上下架</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="刷新" onClick={load} disabled={loading}>
          <ReloadOutlined spin={loading} />
        </button>
      </div>

      <div className="m-sc-stats">
        <div className="m-sc-stat">
          <span>试卷总量</span>
          <b>
            {stats.papers}
            <i>份 · 来自文档库组卷</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>在架考试</span>
          <b>
            {stats.published}
            <i>场 · 学生端可见</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>已下架</span>
          <b>
            {stats.archived}
            <i>场 · 成绩与审计保留</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>平均及格率</span>
          <b>{formatPercent(stats.avg)}</b>
        </div>
      </div>

      <div className="m-chips">
        {([['papers', `试卷库 ${stats.papers}`], ['exams', `考试 ${exams.length}`]] as const).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${tab === k ? ' on' : ''}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      <Input
        allowClear
        prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
        placeholder={tab === 'papers' ? '搜索试卷 / 课程' : '搜索考试名称'}
        className="m-mg-search"
        value={tab === 'papers' ? pKw : eKw}
        onChange={(e) => (tab === 'papers' ? setPKw(e.target.value) : setEKw(e.target.value))}
      />

      {tab === 'papers' ? (
        <div className="m-chips m-mg-sub-chips">
          {PAPER_STATUS.map(([k, label]) => (
            <button key={k} type="button" className={`m-chip${pStatus === k ? ' on' : ''}`} onClick={() => setPStatus(k)}>
              {label}
            </button>
          ))}
          <span className="m-hint m-mg-count">共 {paperRows.length} 份</span>
        </div>
      ) : (
        <div className="m-chips m-mg-sub-chips">
          {EXAM_STATUS.map(([k, label]) => (
            <button key={k} type="button" className={`m-chip${eStatus === k ? ' on' : ''}`} onClick={() => setEStatus(k)}>
              {label}
            </button>
          ))}
          <span className="m-hint m-mg-count">共 {examRows.length} 场</span>
        </div>
      )}

      {loading && papers.length === 0 && exams.length === 0 && <PageLoading tip="正在加载…" minHeight={220} />}

      {loadError && !loading && papers.length === 0 && exams.length === 0 && (
        <PageError
          title="试卷与考试列表加载失败"
          description="请检查网络连接后重试"
          onRetry={load}
          style={{ marginBottom: 0 }}
        />
      )}

      {tab === 'papers' && (
        <>
          {!loading && !loadError && paperRows.length === 0 && <PageEmpty description="没有符合条件的试卷，可先在文档库组卷" />}
          {paperRows.map((p: any) => {
            const rate = Math.min(100, Math.round((Number(p.passRate) || 0) * 100));
            return (
              <article className="m-mg-card" key={p.id}>
                <div className="m-mg-top">
                  <b>{p.title}</b>
                  <StatusBadge kind="examStatus" value={p.status} />
                </div>
                <div className="m-mg-sub">{p.courseName || '未关联课程'}</div>
                <div className="m-mg-metrics">
                  <span>题量 <b>{p.questionCount ?? 0}</b></span>
                  <span>总分 <b>{formatScore(p.totalScore)}</b></span>
                  <span>关联考试 <b>{p.examCount ?? 0}</b></span>
                  <span>及格率 <b>{formatPercent(p.passRate)}</b></span>
                </div>
                <div className="m-bar m-mg-bar" style={{ ['--m-bar-c' as any]: rate < 60 ? 'var(--yj-warn)' : 'var(--yj-pri)' }}>
                  <i style={{ width: `${rate}%` }} />
                </div>
                {(p.groups || []).length > 0 && (
                  <div className="m-mg-tags">
                    {(p.groups || []).slice(0, 4).map((g: any) => (
                      <span className="m-mg-tag" key={g.id}>{g.name}</span>
                    ))}
                    {(p.groups || []).length > 4 && <span className="m-mg-tag">+{(p.groups || []).length - 4}</span>}
                  </div>
                )}
              </article>
            );
          })}
          {!isTeacher && paperRows.length > 0 && (
            <button type="button" className="m-mg-link" onClick={() => nav('/doclib')}>
              去文档库组卷
            </button>
          )}
        </>
      )}

      {tab === 'exams' && (
        <>
          {!loading && !(loadError && papers.length === 0) && examRows.length === 0 && <PageEmpty description="没有符合条件的考试，可在考试发布中发布" />}
          {examRows.map((e: any) => (
            <article className="m-mg-card" key={e.id}>
              <div className="m-mg-top">
                <b>{e.title}</b>
                <StatusBadge kind="examStatus" value={e.status} />
              </div>
              <div className="m-mg-metrics">
                <span>{formatDuration(e.duration)}</span>
                <span>{formatDateTimeRange(e.startAt, e.endAt)}</span>
              </div>
              <div className="m-mg-tags">
                <StatusBadge kind="examType" value={e.type} />
                <span className="m-hint">更新 {formatDateTime(e.updatedAt)}</span>
              </div>
              <div className="m-mg-acts">
                <button type="button" className="m-mg-act" onClick={() => nav(`/stats/${e.id}`)}>
                  <FundOutlined /> 看板
                </button>
                <button
                  type="button"
                  className={`m-mg-act${e.status === 'published' ? ' danger' : ' primary'}`}
                  onClick={() => toggle(e)}
                >
                  <EditOutlined /> {e.status === 'published' ? '下架' : '发布'}
                </button>
              </div>
            </article>
          ))}
          {!isTeacher && examRows.length > 0 && (
            <button type="button" className="m-mg-link" onClick={() => nav('/publish')}>
              去考试发布新建考试
            </button>
          )}
          {examRows.length > 0 && (
            <p className="m-hint" style={{ margin: '2px 4px 6px' }}>
              下架后状态置为「已归档」，学生端不再展示，但历史成绩与审计记录保留。
            </p>
          )}
        </>
      )}
    </div>
  );
}
