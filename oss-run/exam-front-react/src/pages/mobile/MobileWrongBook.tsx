/**
 * 学员端错题本：按「题库错题 / 考试错题」双分类收纳，点击错题包直接进入单题步进式重做页（不再向下展开一堆题目）
 */
import { useEffect, useMemo, useState } from 'react';
import { Empty } from 'antd';
import { BookOutlined, FileDoneOutlined, RightOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';

type SourceTab = 'bank' | 'exam';

export default function MobileWrongBook() {
  const nav = useNavigate();
  const [data, setData] = useState<any>(null);
  const [sourceTab, setSourceTab] = useState<SourceTab>('bank');

  useEffect(() => {
    endpoints.v2WrongRewrites().then(setData).catch(() => {});
    endpoints.v2CheckWrongOverdue().catch(() => {});
  }, []);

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
    return Array.from(map.values());
  }, [currentTabItems, sourceTab]);

  if (!data) return <PageLoading tip="正在加载错题本…" minHeight={280} />;

  return (
    <>
      <div className="zm-seg">
        <button type="button" className={sourceTab === 'bank' ? 'on' : ''} onClick={() => setSourceTab('bank')}>
          <BookOutlined style={{ marginRight: 5 }} />
          题库错题 ({bankItems.length})
        </button>
        <button type="button" className={sourceTab === 'exam' ? 'on' : ''} onClick={() => setSourceTab('exam')}>
          <FileDoneOutlined style={{ marginRight: 5 }} />
          考试错题 ({examItems.length})
        </button>
      </div>

      {groups.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              <span style={{ fontSize: 13, color: '#8c98ad' }}>
                {sourceTab === 'bank' ? '暂无题库错题' : '暂无考试错题'}
              </span>
            }
          />
        </div>
      ) : (
        groups.map((g) => (
          <article
            key={g.title}
            className="kb-exam-item"
            role="button"
            tabIndex={0}
            style={{ cursor: 'pointer' }}
            onClick={() =>
              nav(`/wrong/practice?sourceType=${sourceTab}&title=${encodeURIComponent(g.title)}`)
            }
          >
            <div className="kb-exam-top">
              <h4 className="kb-exam-title">{g.title}</h4>
              <RightOutlined style={{ color: '#c4cddc', marginTop: 4 }} />
            </div>

            <div className="kb-exam-meta">
              <span>{g.total} 题</span>
              {g.pending > 0 && <span style={{ color: '#f97316', fontWeight: 700 }}>待重写 {g.pending}</span>}
              {g.overdue > 0 && <span style={{ color: '#dc2626', fontWeight: 700 }}>逾期 {g.overdue}</span>}
              {g.completed > 0 && <span style={{ color: '#059669' }}>已掌握 {g.completed}</span>}
            </div>
          </article>
        ))
      )}
    </>
  );
}
