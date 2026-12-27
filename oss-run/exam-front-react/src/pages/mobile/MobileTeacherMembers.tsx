/**
 * 教师端：成员（学员列表，支持关注/取消关注，点击进入抖音风个人主页）
 */
import { useEffect, useState } from 'react';
import { Avatar } from 'antd';
import { CloseOutlined, HeartFilled, HeartOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons';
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
  const [q, setQ] = useState('');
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
  const kw = q.trim().toLowerCase();

  /* 支持按姓名或学号搜索；输入 01 / 02 这类短编号时只匹配姓名包含或学号尾号，
     避免学号公共前缀 261040102 把所有学员都命中 */
  const matchSearch = (x: any) => {
    if (!kw) return true;
    const name = String(x.realName || '').toLowerCase();
    const no = String(x.studentNo || '');
    if (name.includes(kw)) return true;
    if (/^\d{1,2}$/.test(kw)) return no.endsWith(kw);
    return no.toLowerCase().includes(kw);
  };
  const searchRank = (x: any) => {
    const name = String(x.realName || '').toLowerCase();
    if (name === kw) return 0;
    if (name.startsWith(kw)) return 1;
    if (name.includes(kw)) return 2;
    return 3;
  };
  /* 搜索时跨越筛选页签在全部学员中查找，便于直接定位“学员01 / 学员02” */
  const scoped = kw
    ? items.filter(matchSearch).sort((a, b) => searchRank(a) - searchRank(b))
    : filter === 'followed'
      ? followedList
      : filter === 'risk'
        ? riskList
        : items;
  const list = scoped;
  /* 精确命中：完整姓名或唯一搜索结果时，直接给出进入该学员主页的入口 */
  const exactHit = kw
    ? list.find((x) => String(x.realName || '').toLowerCase() === kw) || (list.length === 1 ? list[0] : null)
    : null;

  const openProfile = (userId: string) => nav(`/teacher-members/${userId}`);
  const onSearchKeyDown = (ev: React.KeyboardEvent<HTMLInputElement>) => {
    if (ev.key !== 'Enter' || !kw) return;
    const target = exactHit || (list.length === 1 ? list[0] : null);
    if (target) openProfile(target.userId);
  };

  return (
    <>
      <div className="zm-search" style={{ marginTop: 0, marginBottom: 10 }}>
        <SearchOutlined aria-hidden />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder="搜索学员姓名或学号，如 学员01 / 02"
          aria-label="搜索学员姓名或学号"
          enterKeyHint="search"
        />
        {q && (
          <button
            type="button"
            onClick={() => setQ('')}
            style={{ border: 'none', background: 'transparent', color: '#667386', cursor: 'pointer', padding: 4 }}
            aria-label="清空搜索"
          >
            <CloseOutlined />
          </button>
        )}
      </div>

      {kw && exactHit && (
        <button
          type="button"
          onClick={() => openProfile(exactHit.userId)}
          className="kb-pill-btn pri"
          style={{ width: '100%', height: 38, marginBottom: 10, justifyContent: 'center', fontSize: 13 }}
        >
          直接进入「{exactHit.realName}」的主页 <RightOutlined />
        </button>
      )}

      <div className="m-chips" data-swipe-tabs role="tablist" aria-label="学员筛选">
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
          <PageEmpty description={kw ? `未找到与「${q.trim()}」匹配的学员` : '当前分类下暂无学员'} />
        </div>
      ) : (
        <div className="m-card" style={{ padding: '4px 14px' }}>
          {list.map((stu, idx) => (
            <div
              key={stu.userId}
              role="button"
              tabIndex={0}
              onClick={() => openProfile(stu.userId)}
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
                {/* 姓名与学号始终横向同一行展示，避免窄屏下姓名被竖向逐字换行；风险标签放不下时整体换到下一行 */}
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, rowGap: 4, flexWrap: 'wrap' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, whiteSpace: 'nowrap', flex: '0 0 auto' }}>
                    <b style={{ fontSize: 15, color: '#111827', whiteSpace: 'nowrap', flexShrink: 0 }}>{stu.realName}</b>
                    <span style={{ fontSize: 12, color: '#8c98ad', whiteSpace: 'nowrap', flexShrink: 0 }}>{stu.studentNo}</span>
                  </span>
                  {stu.riskTag && (
                    <span className="kb-tag red" style={{ whiteSpace: 'nowrap' }}>
                      {stu.riskTag}
                    </span>
                  )}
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
