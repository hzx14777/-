/**
 * 移动端 AI 题库
 *
 * 与 PC 版共用 /api/v1/ai-bank/summary、/api/v1/ai-bank/questions 与
 * PUT /api/v1/ai-bank/questions/:id/status 同一份题库、同一套上架 / 下架 / 归档操作，
 * 检索维度也与 PC 完全一致：学科、章节、知识点、题型、难度、状态、关键词。
 *
 * 差异只在信息密度：PC 是「步骤条 + 5 张统计卡 + 分类分布 + 7 个筛选控件 + 9 列表格 + 侧边详情」，
 * 移动端收敛为「4 格统计 + 可点分类分布（点即筛选）+ 搜索 + 状态 chips + 学科层级抽屉 + 题目卡 + 全屏详情」。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App as AntApp, Button, Drawer, Input, Select } from 'antd';
import { FilterOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { endpoints } from '../../api';
import { dict, dictOptions } from '../../constants/dictionary';
import { formatAnswer, formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import StatusBadge from './MobileBadge';

const PAGE_SIZE = 10;

type Filters = {
  courseId?: string;
  chapterId?: string;
  kpId?: string;
  type?: string;
  difficulty?: string;
  status?: string;
  kw?: string;
};

const STATUS_QUICK: [string, string][] = [
  ['', '全部'],
  ['published', '已上架'],
  ['offline', '已下架'],
  ['archived', '已归档']
];

export default function MobileAiBank() {
  const { message: msg } = AntApp.useApp();

  const [summary, setSummary] = useState<any>({ total: 0, byStatus: {}, byType: {}, byDifficulty: {}, courses: [], jobs: 0 });
  const [meta, setMeta] = useState<any>({ courses: [], chapters: [] });
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  const [filters, setFilters] = useState<Filters>({});
  const [kwInput, setKwInput] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);

  const [detail, setDetail] = useState<any>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  const activeCount = useMemo(
    () => Object.values(filters).filter((v) => v !== undefined && v !== '').length,
    [filters]
  );

  const query = useMemo(() => {
    const p = new URLSearchParams();
    Object.entries(filters).forEach(([k, v]) => {
      if (v !== undefined && v !== '') p.set(k, String(v));
    });
    p.set('page', String(page));
    p.set('pageSize', String(PAGE_SIZE));
    return p.toString();
  }, [filters, page]);

  const loadSummary = useCallback(() => {
    endpoints.aiBankSummary().then(setSummary).catch(() => {});
  }, []);

  const load = useCallback(() => {
    setLoading(true);
    endpoints
      .aiBankQuestions(query)
      .then((r: any) => {
        setRows((prev) => (page > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setTotal(r.total || 0);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [query, page]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    endpoints.meta().then(setMeta).catch(() => {});
    loadSummary();
  }, [loadSummary]);

  /** 点击分类分布 / 快捷 chips：同值再点一次即取消，和 PC 的 allowClear 行为一致 */
  const toggle = (key: keyof Filters, value?: string) => {
    setPage(1);
    setFilters((f) => {
      const next: Filters = { ...f };
      if (!value || f[key] === value) {
        delete next[key];
      } else {
        next[key] = value;
      }
      // 层级联动：换学科清空章节与知识点，换章节清空知识点（与 PC 一致）
      if (key === 'courseId') {
        delete next.chapterId;
        delete next.kpId;
      }
      if (key === 'chapterId') delete next.kpId;
      return next;
    });
  };

  const reset = () => {
    setPage(1);
    setKwInput('');
    setFilters({});
  };

  const applyKw = () => {
    setPage(1);
    setFilters((f) => ({ ...f, kw: kwInput.trim() || undefined }));
  };

  const chapterOptions = useMemo(() => {
    const list = (meta.chapters || []).filter((c: any) => !filters.courseId || c.courseId === filters.courseId);
    return list.map((c: any) => ({ value: c.id, label: c.name }));
  }, [meta, filters.courseId]);

  const kpOptions = useMemo(() => {
    const ch = (meta.chapters || []).find((c: any) => c.id === filters.chapterId);
    const list = ch
      ? ch.kps
      : (meta.chapters || []).filter((c: any) => !filters.courseId || c.courseId === filters.courseId).flatMap((c: any) => c.kps);
    return (list || []).map((k: any) => ({ value: k.id, label: k.name }));
  }, [meta, filters.courseId, filters.chapterId]);

  const changeStatus = async (q: any, status: string) => {
    try {
      await endpoints.setAiBankStatus(q.id, status);
      msg.success(`「${String(q.stem || '').slice(0, 12)}…」已${dict('questionStatus', status).label.replace('已', '')}`);
      load();
      loadSummary();
      setDetail((d: any) => (d && d.id === q.id ? { ...d, status } : d));
    } catch {
      /* 接口层已提示 */
    }
  };

  const openDetail = (q: any) => {
    setDetail(q);
    setDetailOpen(true);
  };

  const s = summary || {};
  const byType = s.byType || {};
  const byDifficulty = s.byDifficulty || {};

  return (
    <div className="m-ai-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>AI 题库</h2>
          <span>审核通过的题目统一入库管理</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="刷新" onClick={load} disabled={loading}>
          <ReloadOutlined spin={loading} />
        </button>
      </div>

      <div className="m-sc-stats">
        <div className="m-sc-stat">
          <span>题库总量</span>
          <b>
            {s.total || 0}
            <i>题 · 来源 {s.jobs || 0} 个命题任务</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>已上架</span>
          <b>
            {s.byStatus?.published || 0}
            <i>题 · 可用于组卷</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>已下架</span>
          <b>
            {s.byStatus?.offline || 0}
            <i>题 · 暂不参与组卷</i>
          </b>
        </div>
        <div className="m-sc-stat">
          <span>已归档</span>
          <b>{s.byStatus?.archived || 0}</b>
        </div>
      </div>

      {/* 分类分布：点分类即筛选，与 PC 的「分类分布 + 题型/难度下拉」等价 */}
      <div className="m-card m-ai-dist">
        <div className="m-card-title">
          分类分布
          <span className="m-sub">点分类可直接筛选</span>
        </div>
        <div className="m-ai-dist-row">
          <span className="lb">题型</span>
          <div className="m-ai-dist-chips">
            {dictOptions('questionType').map((o) => {
              const n = byType[o.value] || 0;
              return (
                <button
                  key={o.value}
                  type="button"
                  className={`m-chip${filters.type === o.value ? ' on' : ''}${n === 0 ? ' zero' : ''}`}
                  onClick={() => toggle('type', o.value)}
                >
                  {o.label} {n}
                </button>
              );
            })}
          </div>
        </div>
        <div className="m-ai-dist-row">
          <span className="lb">难度</span>
          <div className="m-ai-dist-chips">
            {dictOptions('difficulty').map((o) => {
              const n = byDifficulty[o.value] || 0;
              return (
                <button
                  key={o.value}
                  type="button"
                  className={`m-chip${filters.difficulty === o.value ? ' on' : ''}${n === 0 ? ' zero' : ''}`}
                  onClick={() => toggle('difficulty', o.value)}
                >
                  {o.label} {n}
                </button>
              );
            })}
          </div>
        </div>
        {(s.courses || []).length > 0 && (
          <div className="m-ai-dist-row">
            <span className="lb">学科</span>
            <div className="m-ai-dist-chips">
              {(s.courses || []).map((c: any) => (
                <button
                  key={c.id}
                  type="button"
                  className={`m-chip${filters.courseId === c.id ? ' on' : ''}`}
                  onClick={() => toggle('courseId', c.id)}
                >
                  {c.name} {c.count}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="m-ai-bar">
        <Input
          allowClear
          prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
          placeholder="题干 / 解析关键词"
          className="m-mg-search m-ai-search"
          value={kwInput}
          onChange={(e) => setKwInput(e.target.value)}
          onPressEnter={applyKw}
        />
        <Button className="m-ai-filter-btn" onClick={() => setFilterOpen(true)}>
          <FilterOutlined /> 筛选{activeCount > 0 ? ` ${activeCount}` : ''}
        </Button>
      </div>

      <div className="m-chips m-mg-sub-chips">
        {STATUS_QUICK.map(([k, label]) => (
          <button
            key={k || 'all'}
            type="button"
            className={`m-chip${(filters.status || '') === k ? ' on' : ''}`}
            onClick={() => {
              setPage(1);
              setFilters((f) => {
                const next = { ...f };
                if (k) next.status = k;
                else delete next.status;
                return next;
              });
            }}
          >
            {label}
          </button>
        ))}
        <span className="m-hint m-mg-count">共 {total} 题</span>
      </div>

      {activeCount > 0 && (
        <button type="button" className="m-ai-reset" onClick={reset}>
          已选 {activeCount} 个条件 · 清除全部
        </button>
      )}

      {loading && rows.length === 0 && <PageLoading tip="正在加载题库…" minHeight={220} />}

      {!loading && rows.length === 0 && (
        <PageEmpty description="AI 题库暂无符合条件的题目，可在 AI 命题工作台生成" />
      )}

      {rows.map((r: any) => {
        const kps: string[] = r.kpNames || [];
        return (
          <article className="m-ai-card" key={r.id} onClick={() => openDetail(r)}>
            <div className="m-ai-tags">
              <StatusBadge kind="questionType" value={r.type} />
              <StatusBadge kind="difficulty" value={r.difficulty} />
              <StatusBadge kind="questionStatus" value={r.status} />
              <span className="m-hint m-ai-time">{formatDateTime(r.createdAt)}</span>
            </div>
            <p className="m-ai-stem">{r.stem}</p>
            <div className="m-ai-meta">
              {r.courseName || '-'} · {r.chapterName || '-'}
            </div>
            {kps.length > 0 && (
              <div className="m-ai-kps">
                {kps.slice(0, 3).map((n) => (
                  <span className="m-mg-tag" key={n}>{n}</span>
                ))}
                {kps.length > 3 && <span className="m-mg-tag">+{kps.length - 3}</span>}
              </div>
            )}
            <div className="m-ai-acts" onClick={(e) => e.stopPropagation()}>
              <button type="button" className="m-mg-act" onClick={() => openDetail(r)}>
                查看
              </button>
              {r.status !== 'published' && (
                <button type="button" className="m-mg-act primary" onClick={() => changeStatus(r, 'published')}>
                  上架
                </button>
              )}
              {r.status === 'published' && (
                <button type="button" className="m-mg-act" onClick={() => changeStatus(r, 'offline')}>
                  下架
                </button>
              )}
              {r.status !== 'archived' && (
                <button type="button" className="m-mg-act danger" onClick={() => changeStatus(r, 'archived')}>
                  归档
                </button>
              )}
            </div>
          </article>
        );
      })}

      {rows.length > 0 && rows.length < total && (
        <div className="m-sc-more">
          <Button block loading={loading} onClick={() => setPage(page + 1)}>
            加载更多（{rows.length}/{total}）
          </Button>
        </div>
      )}

      {/* 学科 / 章节 / 知识点：PC 的三个下拉在移动端收进抽屉，避免顶部堆 7 个控件 */}
      <Drawer
        title="按学科层级筛选"
        placement="bottom"
        height="auto"
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 18px' } }}
        destroyOnClose
      >
        <div className="m-ai-form">
          <label>
            <span>学科 / 课程</span>
            <Select
              allowClear
              placeholder="全部学科"
              style={{ width: '100%' }}
              value={filters.courseId}
              options={(meta.courses || []).map((c: any) => ({ value: c.id, label: c.name }))}
              onChange={(v) => toggle('courseId', v)}
            />
          </label>
          <label>
            <span>章节</span>
            <Select
              allowClear
              placeholder={filters.courseId ? '全部章节' : '先选学科可缩小范围'}
              style={{ width: '100%' }}
              value={filters.chapterId}
              options={chapterOptions}
              onChange={(v) => toggle('chapterId', v)}
            />
          </label>
          <label>
            <span>知识点</span>
            <Select
              allowClear
              placeholder={filters.chapterId ? '全部知识点' : '全部知识点'}
              style={{ width: '100%' }}
              value={filters.kpId}
              options={kpOptions}
              onChange={(v) => toggle('kpId', v)}
            />
          </label>
        </div>
        <div className="m-ai-form-acts">
          <button type="button" className="m-mg-act" onClick={reset}>
            清空全部条件
          </button>
          <button type="button" className="m-mg-act primary" onClick={() => setFilterOpen(false)}>
            查看 {total} 题
          </button>
        </div>
      </Drawer>

      {/* 题目详情：PC 是 640 宽的侧边抽屉，移动端改为 92% 底部面板，题干/选项/答案/解析/溯源完整保留 */}
      <Drawer
        title="题目详情"
        placement="bottom"
        height="92%"
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '0 14px 24px' } }}
        destroyOnClose
      >
        {detail && (
          <div className="m-ai-detail">
            <div className="m-ai-tags">
              <StatusBadge kind="questionType" value={detail.type} />
              <StatusBadge kind="difficulty" value={detail.difficulty} />
              <StatusBadge kind="questionStatus" value={detail.status} />
              <span className="m-badge pri">AI 生成</span>
            </div>

            <p className="m-ai-dstem">{detail.stem}</p>

            {(detail.options || []).length > 0 && (
              <div className="m-ai-opts">
                {(detail.options || []).map((o: any) => (
                  <div className={`m-ai-opt${detail.answer === o.id ? ' right' : ''}`} key={o.id}>
                    <b>{o.id}.</b> {o.content}
                    {detail.answer === o.id && <span className="m-badge ok">正确答案</span>}
                  </div>
                ))}
              </div>
            )}

            <div className="m-ai-info">
              <div className="m-ai-row">
                <span className="lb">答案</span>
                <span className="vl">{formatAnswer(detail.answer, detail.type) || '-'}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">解析</span>
                <span className="vl">{detail.analysis || '-'}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">学科 / 章节</span>
                <span className="vl">{detail.courseName || '-'} / {detail.chapterName || '-'}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">知识点</span>
                <span className="vl">{(detail.kpNames || []).join('、') || '-'}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">来源任务</span>
                <span className="vl mono">{detail.sourceJobId || '-'}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">审核人 / 时间</span>
                <span className="vl">{detail.reviewedBy || '-'} / {formatDateTime(detail.reviewedAt)}</span>
              </div>
              <div className="m-ai-row">
                <span className="lb">正文溯源</span>
                <span className="vl">
                  {detail.trace
                    ? `章节 ${detail.trace.chapterId} · 哈希 ${detail.trace.bodyHash} · 模型 ${detail.trace.model}`
                    : '-'}
                </span>
              </div>
              <div className="m-ai-row">
                <span className="lb">入库时间</span>
                <span className="vl">{formatDateTime(detail.createdAt)}</span>
              </div>
            </div>

            <div className="m-ai-dacts">
              {detail.status !== 'published' && (
                <button type="button" className="m-gr-submit" onClick={() => changeStatus(detail, 'published')}>
                  上架到题库
                </button>
              )}
              {detail.status === 'published' && (
                <button type="button" className="m-mg-act" onClick={() => changeStatus(detail, 'offline')}>
                  下架
                </button>
              )}
              {detail.status !== 'archived' && (
                <button type="button" className="m-mg-act danger" onClick={() => changeStatus(detail, 'archived')}>
                  归档
                </button>
              )}
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
