/**
 * 学员端错题本：按「题库错题 / 考试错题」双分类收纳，点击错题包直接进入单题步进式重做页（不再向下展开一堆题目）
 * 支持 /wrong?tab=bank|exam 直达指定分类，切换分类时同步 URL，刷新/返回后仍停留在原分类
 */
import { useEffect, useMemo, useState } from 'react';
import { BookOutlined, FileDoneOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

type SourceTab = 'bank' | 'exam';

export default function MobileWrongBook() {
  const nav = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam: SourceTab = searchParams.get('tab') === 'exam' ? 'exam' : 'bank';
  const [data, setData] = useState<any>(null);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const [reloadKey, setReloadKey] = useState(0);
  const [sourceTab, setSourceTab] = useState<SourceTab>(tabParam);

  useEffect(() => {
    setSourceTab(tabParam);
  }, [tabParam]);

  useEffect(() => {
    let alive = true;
    setState('loading');
    /* 先让服务端刷新逾期状态，再拉取列表，保证「已逾期」标签与列表一致 */
    endpoints
      .v2CheckWrongOverdue()
      .catch(() => null)
      .then(() => endpoints.v2WrongRewrites())
      .then((d: any) => {
        if (!alive) return;
        setData(d);
        setState('ok');
      })
      .catch(() => {
        if (!alive) return;
        setState('error');
      });
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  const switchTab = (tab: SourceTab) => {
    setSourceTab(tab);
    const next = new URLSearchParams(searchParams);
    if (tab === 'bank') next.delete('tab');
    else next.set('tab', tab);
    setSearchParams(next, { replace: true });
  };

  const all: any[] = useMemo(() => data?.items || [], [data]);
  const bankItems = useMemo(() => all.filter((x) => (x.sourceType || 'bank') === 'bank'), [all]);
  const examItems = useMemo(() => all.filter((x) => x.sourceType === 'exam'), [all]);
  const currentTabItems = sourceTab === 'bank' ? bankItems : examItems;

  const groups = useMemo(() => {
    const map = new Map<string, { title: string; courseName: string; total: number; pending: number; overdue: number; completed: number }>();
    currentTabItems.forEach((item) => {
      const title = item.sourceTitle || (sourceTab === 'exam' ? `${item.courseName || ''}周考` : `${item.courseName || ''}题库`);
      if (!map.has(title)) {
        map.set(title, { title, courseName: item.courseName || '', total: 0, pending: 0, overdue: 0, completed: 0 });
      }
      const g = map.get(title)!;
      g.total += 1;
      if (item.rewriteStatus === 'overdue') g.overdue += 1;
      else if (item.rewriteStatus === 'completed') g.completed += 1;
      else g.pending += 1;
    });
    /* 未订正的错题包优先展示，已全部订正的排到后面 */
    return Array.from(map.values()).sort((a, b) => {
      const aTodo = a.pending + a.overdue;
      const bTodo = b.pending + b.overdue;
      if (aTodo !== bTodo) return bTodo - aTodo;
      return b.total - a.total;
    });
  }, [currentTabItems, sourceTab]);

  if (!data) {
    if (state === 'error') {
      return (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty
            description="错题本加载失败，请检查网络后重试"
            action={
              <button type="button" className="kb-pill-btn pri" onClick={() => setReloadKey((k) => k + 1)}>
                <ReloadOutlined /> 重新加载
              </button>
            }
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载错题本…" minHeight={280} />;
  }

  return (
    <>
      <div className="zm-seg" data-swipe-tabs role="tablist" aria-label="错题分类">
        <button
          type="button"
          role="tab"
          aria-selected={sourceTab === 'bank'}
          className={sourceTab === 'bank' ? 'on' : ''}
          onClick={() => switchTab('bank')}
        >
          <BookOutlined style={{ marginRight: 5 }} />
          题库错题 ({bankItems.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={sourceTab === 'exam'}
          className={sourceTab === 'exam' ? 'on' : ''}
          onClick={() => switchTab('exam')}
        >
          <FileDoneOutlined style={{ marginRight: 5 }} />
          考试错题 ({examItems.length})
        </button>
      </div>

      {groups.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty
            description={sourceTab === 'bank' ? '暂无题库错题' : '暂无考试错题'}
            action={
              <button type="button" className="kb-pill-btn soft" onClick={() => nav('/hall')}>
                返回题库首页
              </button>
            }
          />
        </div>
      ) : (
        groups.map((g) => {
          const todo = g.pending + g.overdue;
          return (
            <button
              key={g.title}
              type="button"
              className="kb-exam-item wb-group"
              aria-label={`${g.title}：共 ${g.total} 题${todo > 0 ? `，待重写 ${todo} 题` : '，已全部订正'}，点击进入重写`}
              onClick={() => nav(`/wrong/practice?sourceType=${sourceTab}&title=${encodeURIComponent(g.title)}`)}
            >
              <span className="kb-exam-top">
                <span className="kb-exam-title">{g.title}</span>
                <RightOutlined style={{ color: '#667386', marginTop: 4, fontSize: 12 }} aria-hidden />
              </span>

              <span className="kb-exam-meta">
                <span>{g.total} 题</span>
                {g.pending > 0 && <span style={{ color: '#c2410c', fontWeight: 700 }}>待重写 {g.pending}</span>}
                {g.overdue > 0 && <span style={{ color: '#dc2626', fontWeight: 700 }}>逾期 {g.overdue}</span>}
                {g.completed > 0 && <span style={{ color: '#059669' }}>已订正 {g.completed}</span>}
              </span>

              <span className="wb-group-foot">{todo > 0 ? `还有 ${todo} 题待重写` : '已全部订正，可再次巩固'} · 点击进入重写</span>
            </button>
          );
        })
      )}
    </>
  );
}
