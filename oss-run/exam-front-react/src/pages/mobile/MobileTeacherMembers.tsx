/**
 * 教师端：成员（学员列表，支持关注/取消关注，点击进入抖音风个人主页）
 */
import { useEffect, useState } from 'react';
import { Avatar } from 'antd';
import { HeartFilled, HeartOutlined, RightOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import PageEmpty from '../../components/PageEmpty';

export default function MobileTeacherMembers() {
  const nav = useNavigate();
  const [items, setItems] = useState<any[] | null>(null);
  const [filter, setFilter] = useState<'all' | 'followed' | 'risk'>('all');
  const [loadError, setLoadError] = useState(false);

  const load = () => {
    setLoadError(false);
    endpoints
      .v2TeacherMembers()
      .then((r: any) => setItems(r.items || []))
      .catch(() => setLoadError(true));
  };

  useEffect(() => {
    load();
  }, []);

  /* 服务端实时同步：学员交卷、刷题、错题重写、阅卷确认与关注变化时，成员列表自动刷新 */
  useSyncRefresh(
    ['exam.submitted', 'exam.graded', 'exam.ai_scored', 'practice.submitted', 'wrong.submitted', 'teacher.follow', 'exam.published'],
    () => load()
  );

  if (!items) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="班级学员加载失败"
            description="请检查网络连接后重试"
            onRetry={load}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载班级学员…" minHeight={280} />;
  }

  const toggleFollow = async (ev: any, userId: string) => {
    ev.stopPropagation();
    await endpoints.v2ToggleFollowMember(userId);
    load();
  };

  const followedList = items.filter((x) => x.followed);
  const riskList = items.filter((x) => x.riskTag || x.wrongOverdue > 0 || x.bankRate < 50);
  const list = filter === 'followed' ? followedList : filter === 'risk' ? riskList : items;

  return (
    <>
      <div className="m-chips">
        <button type="button" className={`m-chip${filter === 'all' ? ' on' : ''}`} onClick={() => setFilter('all')}>
          全部学员 ({items.length})
        </button>
        <button type="button" className={`m-chip${filter === 'followed' ? ' on' : ''}`} onClick={() => setFilter('followed')}>
          已关注 ({followedList.length})
        </button>
        <button type="button" className={`m-chip${filter === 'risk' ? ' on' : ''}`} onClick={() => setFilter('risk')}>
          需关注 ({riskList.length})
        </button>
      </div>

      {list.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty description="当前分类下暂无学员" />
        </div>
      ) : (
        <div className="m-card" style={{ padding: '4px 14px' }}>
          {list.map((stu, idx) => (
            <div
              key={stu.userId}
              role="button"
              tabIndex={0}
              onClick={() => nav(`/teacher-members/${stu.userId}`)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '13px 0',
                borderBottom: idx === list.length - 1 ? 'none' : '1px solid #f1f4f9',
                cursor: 'pointer'
              }}
            >
              <Avatar size={44} style={{ background: stu.avatarColor || '#1677ff', fontWeight: 700, flex: '0 0 auto' }}>
                {String(stu.realName || '学').slice(0, 1)}
              </Avatar>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <b style={{ fontSize: 15, color: '#111827' }}>{stu.realName}</b>
                  <span style={{ fontSize: 12, color: '#8c98ad' }}>{stu.studentNo}</span>
                  {stu.riskTag && <span className="kb-tag red">{stu.riskTag}</span>}
                </div>
                <div style={{ fontSize: 12, color: '#6b788e', marginTop: 4 }}>
                  题库 {stu.bankRate}% · 周考均分 {stu.avgExamScore ?? '—'} · 错题 {stu.wrongPending + stu.wrongOverdue}
                </div>
              </div>
              <button
                type="button"
                onClick={(ev) => toggleFollow(ev, stu.userId)}
                className={`kb-pill-btn ${stu.followed ? 'gray' : 'pri'}`}
                style={{ height: 30, padding: '0 12px', fontSize: 12 }}
              >
                {stu.followed ? <HeartFilled style={{ color: '#ef4444' }} /> : <HeartOutlined />}
                <span>{stu.followed ? '已关注' : '关注'}</span>
              </button>
              <RightOutlined style={{ color: '#c4cddc', fontSize: 12 }} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}
