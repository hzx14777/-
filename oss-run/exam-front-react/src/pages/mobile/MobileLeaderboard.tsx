/**
 * 移动端全班排行榜（大厂 App 级清爽视觉）
 * - 彻底移除「全班排行榜 / 历史解析报告」顶部双切换与「我的排名」文字段（已移至历史解析报告）
 * - 考试选择改为领奖台顶部的精致下拉选择框
 * - 对当前登录用户的头像做双层高亮光环 + 「我」角标突出设计，一眼找到自己位置
 */
import { useEffect, useState } from 'react';
import { Avatar, Select } from 'antd';
import { CrownFilled, TrophyFilled } from '@ant-design/icons';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

function fmtSec(sec?: number) {
  if (!sec) return '—';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}分${s}秒`;
}

export default function MobileLeaderboard() {
  const { user } = useSession();
  const [examId, setExamId] = useState<string>('');
  const [board, setBoard] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    const q = examId ? `examId=${encodeURIComponent(examId)}` : '';
    endpoints
      .v2Leaderboard(q)
      .then((b: any) => {
        setBoard(b);
        if (!examId && b?.currentExam?.id) setExamId(b.currentExam.id);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [examId]);

  if (loading && !board) return <PageLoading tip="正在加载排行榜…" minHeight={280} />;

  const exams: any[] = board?.exams || [];
  const items: any[] = board?.items || [];
  const top3 = items.slice(0, 3);
  const isCurrentUser = (p: any) =>
    p.userId === (user?.userId || (user as any)?.id) || (!!user?.studentNo && p.studentNo === user.studentNo);

  return (
    <>
      {/* 顶部大厂级阶梯领奖台 + 优雅内置下拉选择考试 */}
      <section
        style={{
          background: '#1677ff',
          borderRadius: 18,
          padding: '14px 14px 18px',
          color: '#ffffff',
          marginBottom: 14,
          boxShadow: '0 8px 22px rgba(22, 119, 255, 0.18)'
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16 }}>
          <TrophyFilled style={{ color: '#fde047', fontSize: 18, flex: '0 0 auto' }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <Select
              value={examId || board?.currentExam?.id}
              onChange={(v) => setExamId(v)}
              style={{ width: '100%' }}
              size="large"
              popupMatchSelectWidth={false}
              options={exams.map((ex) => ({ value: ex.id, label: ex.title }))}
            />
          </div>
          <span
            style={{
              flex: '0 0 auto',
              fontSize: 11.5,
              background: 'rgba(255,255,255,0.18)',
              padding: '4px 9px',
              borderRadius: 99,
              fontWeight: 600
            }}
          >
            {items.length} 人
          </span>
        </div>

        {top3.length > 0 ? (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.12fr 1fr', gap: 8, alignItems: 'end', textAlign: 'center' }}>
            {[top3[1], top3[0], top3[2]].map((p, idx) => {
              if (!p) return <div key={idx} />;
              const isFirst = p.rank === 1;
              const isMe = isCurrentUser(p);
              const crownColor = p.rank === 1 ? '#fde047' : p.rank === 2 ? '#e2e8f0' : '#fdba74';
              const avaNode = (
                <Avatar
                  size={isFirst ? 50 : 42}
                  src={p.avatarUrl || undefined}
                  style={{
                    background: isMe ? '#f97316' : 'rgba(255,255,255,0.28)',
                    fontWeight: 800,
                    fontSize: isFirst ? 18 : 15
                  }}
                >
                  {String(p.realName || '学').slice(0, 1)}
                </Avatar>
              );

              return (
                <div
                  key={p.userId}
                  style={{
                    background: isFirst ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.12)',
                    borderRadius: 16,
                    padding: isFirst ? '14px 6px 12px' : '10px 6px',
                    border: isMe
                      ? '2px solid #fde047'
                      : isFirst
                        ? '1.5px solid rgba(255,255,255,0.45)'
                        : '1px solid rgba(255,255,255,0.18)'
                  }}
                >
                  <CrownFilled style={{ color: crownColor, fontSize: isFirst ? 20 : 16, marginBottom: 6 }} />
                  <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 6 }}>
                    {isMe ? (
                      <span className="zm-me-avatar-wrap">
                        {avaNode}
                        <span className="zm-me-badge-dot">我</span>
                      </span>
                    ) : (
                      avaNode
                    )}
                  </div>
                  <div style={{ fontSize: 13.5, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {p.realName}
                  </div>
                  <div style={{ fontSize: isFirst ? 21 : 18, fontWeight: 900, marginTop: 2 }}>
                    {formatScore(p.score)}
                    <span style={{ fontSize: 10.5, fontWeight: 500, marginLeft: 1 }}>分</span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div style={{ textAlign: 'center', padding: '14px 0', opacity: 0.9 }}>暂无排行数据</div>
        )}
      </section>

      {/* 纯白榜单列表（当前用户行突出高亮 + 脉冲光环头像） */}
      <div className="m-card" style={{ padding: '6px 12px' }}>
        {items.length === 0 ? (
          <PageEmpty description="暂无同学交卷成绩" />
        ) : (
          items.map((p, i) => {
            const isMe = isCurrentUser(p);
            const ava = (
              <Avatar
                size={38}
                src={p.avatarUrl || undefined}
                style={{ background: isMe ? '#f97316' : '#1677ff', fontWeight: 700, flex: '0 0 auto' }}
              >
                {String(p.realName || '学').slice(0, 1)}
              </Avatar>
            );

            return (
              <div
                key={p.userId}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '12px 10px',
                  margin: isMe ? '4px -4px' : 0,
                  borderRadius: isMe ? 12 : 0,
                  background: isMe ? '#edf5ff' : 'transparent',
                  border: isMe ? '1.5px solid #91caff' : 'none',
                  borderBottom: !isMe && i < items.length - 1 ? '1px solid #f1f4f9' : undefined
                }}
              >
                <span
                  style={{
                    width: 24,
                    textAlign: 'center',
                    fontWeight: 900,
                    fontSize: p.rank <= 3 ? 16 : 14,
                    color: p.rank === 1 ? '#f59e0b' : p.rank === 2 ? '#64748b' : p.rank === 3 ? '#ea580c' : '#94a3b8'
                  }}
                >
                  {p.rank}
                </span>

                {isMe ? (
                  <span className="zm-me-avatar-wrap">
                    {ava}
                    <span className="zm-me-badge-dot">我</span>
                  </span>
                ) : (
                  ava
                )}

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <b style={{ fontSize: 15, color: isMe ? '#1677ff' : '#111827' }}>{p.realName}</b>
                  </div>
                  <div style={{ fontSize: 11.5, color: '#8c98ad', marginTop: 2 }}>
                    {p.studentNo} · {fmtSec(p.durationSec)}
                  </div>
                </div>

                <div style={{ textAlign: 'right' }}>
                  <div style={{ fontSize: 19, fontWeight: 800, fontVariantNumeric: 'tabular-nums', color: p.passed ? '#059669' : '#dc2626' }}>
                    {formatScore(p.score)}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );
}
