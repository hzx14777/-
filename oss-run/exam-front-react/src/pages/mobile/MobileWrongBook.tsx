/**
 * 移动端错题本
 *
 * PC 版是「左侧知识点分布 + 右侧错题卡片」的双栏，窄屏下左侧栏会被挤掉。
 * 移动端把知识点改成横向 chips（含条数），保留 PC 的核心判定逻辑：
 * 按出错次数排序、可标记已掌握、展开看选项与解析。
 */
import { useEffect, useMemo, useState } from 'react';
import { Button, Empty, Input, Tag } from 'antd';
import { CheckOutlined, DownOutlined, SearchOutlined, UpOutlined } from '@ant-design/icons';
import { endpoints } from '../../api';
import { formatAnswer, formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import { StatusTag } from '../../components';

type Filter = 'all' | 'todo' | 'done';

export default function MobileWrongBook() {
  const [d, setD] = useState<any>(null);
  const [kp, setKp] = useState<string | undefined>();
  const [kw, setKw] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [sort, setSort] = useState<'count' | 'recent'>('count');
  const [open, setOpen] = useState<Set<string>>(new Set());

  const load = () => endpoints.wrongBook().then(setD).catch(() => {});

  useEffect(() => {
    load();
  }, []);

  const all = useMemo<any[]>(() => d?.list || [], [d]);
  const kpStat = useMemo<any[]>(() => d?.kpStat || [], [d]);

  const stats = useMemo(() => {
    const done = all.filter((x) => x.mastered).length;
    return {
      total: all.length,
      todo: all.length - done,
      done,
      hot: all.filter((x) => (x.wrongCount || 0) >= 2).length
    };
  }, [all]);

  const list = useMemo(() => {
    const s = String(kw).trim().toLowerCase();
    const rows = all.filter((x) => {
      if (kp && !(x.kp || []).includes(kp)) return false;
      if (filter === 'todo' && x.mastered) return false;
      if (filter === 'done' && !x.mastered) return false;
      if (s) {
        const hay = `${x.stem} ${(x.kpNames || []).join(' ')} ${x.chapterName || ''}`.toLowerCase();
        if (!hay.includes(s)) return false;
      }
      return true;
    });
    return rows.sort((a, b) =>
      sort === 'count' ? b.wrongCount - a.wrongCount : String(b.lastAt || '').localeCompare(String(a.lastAt || ''))
    );
  }, [all, kp, kw, filter, sort]);

  if (!d) return <PageLoading tip="正在加载错题本…" minHeight={280} />;

  const toggle = async (qid: string, mastered: boolean) => {
    await endpoints.masterWrong(qid, mastered);
    load();
  };

  const expand = (qid: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(qid)) next.delete(qid);
      else next.add(qid);
      return next;
    });
  };

  return (
    <>
      <div className="m-stats">
        <div className="m-stat">
          <span>错题总数</span>
          <b>{stats.total}</b>
          <i>道</i>
        </div>
        <div className="m-stat">
          <span>待攻克</span>
          <b style={{ color: '#D4380D' }}>{stats.todo}</b>
          <i>道</i>
        </div>
        <div className="m-stat">
          <span>已掌握</span>
          <b style={{ color: '#0F9D76' }}>{stats.done}</b>
          <i>道</i>
        </div>
        <div className="m-stat">
          <span>重复出错</span>
          <b style={{ color: '#C2761B' }}>{stats.hot}</b>
          <i>道</i>
        </div>
      </div>

      <Input
        allowClear
        value={kw}
        onChange={(e) => setKw(e.target.value)}
        placeholder="搜索题干、知识点或章节"
        prefix={<SearchOutlined style={{ color: '#9FB0C9' }} />}
        style={{ height: 42, fontSize: 16, borderRadius: 12, marginBottom: 10 }}
      />

      <div className="m-chips">
        <button type="button" className={`m-chip${!kp ? ' on' : ''}`} onClick={() => setKp(undefined)}>
          全部知识点 {stats.total}
        </button>
        {kpStat.map((k: any) => (
          <button
            key={k.id || k.name}
            type="button"
            className={`m-chip${kp === (k.id || k.name) ? ' on' : ''}`}
            onClick={() => setKp(k.id || k.name)}
          >
            {k.name} {k.count ?? ''}
          </button>
        ))}
      </div>

      <div className="m-chips">
        {(
          [
            { key: 'all', label: '全部' },
            { key: 'todo', label: '待攻克' },
            { key: 'done', label: '已掌握' }
          ] as { key: Filter; label: string }[]
        ).map((f) => (
          <button key={f.key} type="button" className={`m-chip${filter === f.key ? ' on' : ''}`} onClick={() => setFilter(f.key)}>
            {f.label}
          </button>
        ))}
        <button type="button" className={`m-chip${sort === 'count' ? ' on' : ''}`} onClick={() => setSort(sort === 'count' ? 'recent' : 'count')}>
          {sort === 'count' ? '按出错次数' : '按最近出错'}
        </button>
      </div>

      {list.length === 0 ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={<span style={{ fontSize: 12.5, color: 'var(--yj-muted)' }}>没有符合条件的错题，换个筛选条件看看</span>}
        />
      ) : (
        list.map((w: any, i: number) => {
          const expanded = open.has(w.qid);
          return (
            <article key={w.qid} className={`m-wrong-item${w.mastered ? ' mastered' : ''}`}>
              <div className="m-wrong-head">
                <span className="no">{String(i + 1).padStart(2, '0')}</span>
                <div className="m-wrong-stem">
                  {w.stem}
                  <div style={{ marginTop: 6, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <StatusTag kind="questionType" value={w.type} />
                    <span className={`m-badge ${w.wrongCount >= 2 ? 'bad' : 'warn'}`}>错 {w.wrongCount} 次</span>
                    {w.mastered && <span className="m-badge ok">已掌握</span>}
                  </div>
                </div>
              </div>

              <div className="m-wrong-meta">
                {w.chapterName && <span>{w.chapterName}</span>}
                {(w.kpNames || []).map((n: string) => (
                  <Tag key={n} style={{ marginInlineEnd: 0, fontSize: 10.5, lineHeight: '18px', padding: '0 6px' }}>
                    {n}
                  </Tag>
                ))}
                <span>最近错于 {formatDateTime(w.lastAt)}</span>
              </div>

              <div className="m-wrong-ans">
                <span className="mine">
                  我的作答 <b>{formatAnswer(w.myAnswer, w.type) || '未作答'}</b>
                </span>
                <span className="right">
                  正确答案 <b>{formatAnswer(w.answer, w.type)}</b>
                </span>
              </div>

              {expanded && (
                <>
                  {(w.options || []).length > 0 && (
                    <div className="m-options">
                      {(w.options || []).map((o: any) => (
                        <div key={o.id} className={`opt${String(w.answer || '').includes(o.id) ? ' hit' : ''}`}>
                          <b>{o.id}.</b>
                          <span>{o.content}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="m-analysis">
                    <b style={{ color: '#415066' }}>解析：</b>
                    {w.analysis || '该题暂未录入解析，可联系任课教师补充。'}
                  </div>
                </>
              )}

              <div className="m-wrong-foot">
                <span className="sp" />
                <Button size="middle" onClick={() => expand(w.qid)} icon={expanded ? <UpOutlined /> : <DownOutlined />}>
                  {expanded ? '收起' : '展开解析'}
                </Button>
                <Button
                  size="middle"
                  type={w.mastered ? 'default' : 'primary'}
                  ghost={!w.mastered}
                  icon={w.mastered ? undefined : <CheckOutlined />}
                  onClick={() => toggle(w.qid, !w.mastered)}
                >
                  {w.mastered ? '取消掌握' : '标记掌握'}
                </Button>
              </div>
            </article>
          );
        })
      )}

      <p className="m-hint" style={{ margin: '14px 2px 0' }}>
        所有条目来自已判分答卷，不含待阅卷的简答题；标记掌握后不再计入待攻克，但记录保留供复习。
      </p>
    </>
  );
}
