/**
 * 教师端：抖音风学员个人主页（关注/取消关注 + 三联数据 + 按「考试记录 / 题库记录」双 Tab 划分 + AI 一键分析）
 */
import { useEffect, useState } from 'react';
import { Avatar } from 'antd';
import { HeartFilled, HeartOutlined, RobotOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import PageEmpty from '../../components/PageEmpty';

export default function MobileTeacherMemberDetail() {
  const { userId } = useParams();
  const nav = useNavigate();
  const [data, setData] = useState<any>(null);
  const [tab, setTab] = useState<'exam' | 'bank'>('exam');

  const [loadError, setLoadError] = useState(false);

  const load = () => {
    if (!userId) return;
    setLoadError(false);
    endpoints
      .v2TeacherMemberProfile(userId)
      .then(setData)
      .catch(() => setLoadError(true));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  /* 服务端实时同步：该学员交卷、刷题、错题重写、阅卷确认或关注状态变化时，个人主页自动刷新 */
  useSyncRefresh(
    ['exam.submitted', 'exam.graded', 'exam.ai_scored', 'practice.submitted', 'wrong.submitted', 'teacher.follow'],
    () => load()
  );

  if (!data) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="学员主页加载失败"
            description="请检查网络连接后重试"
            onRetry={load}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载学员主页…" minHeight={280} />;
  }

  const stu = data.student;
  const examHistory: any[] = data.examHistory || [];
  const bankHistory: any[] = data.bankHistory || [];

  const toggleFollow = async () => {
    await endpoints.v2ToggleFollowMember(stu.userId);
    load();
  };

  return (
    <>
      {/* 抖音风个人主页头部卡片 */}
      <section className="m-card" style={{ padding: '18px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <Avatar size={64} style={{ background: stu.avatarColor || '#1677ff', fontSize: 24, fontWeight: 800, flex: '0 0 auto' }}>
            {String(stu.realName || '学').slice(0, 1)}
          </Avatar>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h2 style={{ margin: 0, fontSize: 19, fontWeight: 800, color: '#111827' }}>{stu.realName}</h2>
              {stu.riskTag && <span className="kb-tag red">{stu.riskTag}</span>}
            </div>
            <div style={{ fontSize: 12.5, color: '#6b788e', marginTop: 4 }}>
              学号 {stu.studentNo} · {stu.dept}
            </div>
          </div>
        </div>

        {/* 三联数据统计 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginTop: 16, textAlign: 'center', padding: '10px 0', borderTop: '1px solid #f1f4f9', borderBottom: '1px solid #f1f4f9' }}>
          <div>
            <b style={{ fontSize: 20, color: '#111827' }}>{stu.bankDone}</b>
            <div style={{ fontSize: 12, color: '#667386' }}>累计刷题</div>
          </div>
          <div>
            <b style={{ fontSize: 20, color: '#1677ff' }}>{stu.avgExamScore ?? '—'}</b>
            <div style={{ fontSize: 11.5, color: '#8c98ad' }}>周考均分</div>
          </div>
          <div>
            <b style={{ fontSize: 20, color: stu.wrongOverdue > 0 ? '#ef4444' : '#111827' }}>{data.wrongCount || 0}</b>
            <div style={{ fontSize: 11.5, color: '#8c98ad' }}>错题总数</div>
          </div>
        </div>

        {/* 关注 + AI 诊断双操作按钮 */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 14 }}>
          <button
            type="button"
            onClick={toggleFollow}
            className={`kb-pill-btn ${stu.followed ? 'gray' : 'pri'}`}
            style={{ justifyContent: 'center', height: 40, fontSize: 13.5 }}
          >
            {stu.followed ? <HeartFilled style={{ color: '#ef4444' }} /> : <HeartOutlined />}
            <span>{stu.followed ? '已关注' : '关注学员'}</span>
          </button>
          <button
            type="button"
            onClick={() => nav(`/teacher-ai?studentId=${stu.userId}&name=${encodeURIComponent(stu.realName)}`)}
            className="kb-pill-btn soft"
            style={{ justifyContent: 'center', height: 40, fontSize: 13.5 }}
          >
            <RobotOutlined />
            <span>AI 诊断该学员</span>
          </button>
        </div>
      </section>

      {/* 考试记录 / 题库记录 双 Tab */}
      <div className="zm-seg" style={{ marginTop: 12 }}>
        <button type="button" className={tab === 'exam' ? 'on' : ''} onClick={() => setTab('exam')}>
          考试成绩 ({examHistory.length})
        </button>
        <button type="button" className={tab === 'bank' ? 'on' : ''} onClick={() => setTab('bank')}>
          题库进度 ({bankHistory.length})
        </button>
      </div>

      {tab === 'exam' ? (
        examHistory.length === 0 ? (
          <div className="m-card" style={{ padding: '24px 16px' }}>
            <PageEmpty description="该学员暂无历史周考成绩" />
          </div>
        ) : (
          examHistory.map((ex) => (
            <article key={ex.attemptId} className="kb-exam-item">
              <div className="kb-exam-top">
                <span className={`kb-tag ${ex.passed ? 'mint' : 'red'}`}>{ex.passed ? '已达标' : '未达标'}</span>
                <h4 className="kb-exam-title">{ex.examTitle}</h4>
                <b style={{ fontSize: 18, color: ex.passed ? '#059669' : '#dc2626' }}>{ex.score}分</b>
              </div>
              <div className="kb-exam-meta">
                <span>全班第 {ex.rank} 名</span>
                <span>正确率 {ex.accuracy}%</span>
                <span>用时 {Math.round((ex.durationSec || 0) / 60)} 分钟</span>
              </div>
            </article>
          ))
        )
      ) : bankHistory.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 16px' }}>
          <PageEmpty description="暂无题库练习记录" />
        </div>
      ) : (
        bankHistory.map((b) => (
          <article key={b.bankId} className="kb-exam-item">
            <div className="kb-exam-top" style={{ justifyContent: 'space-between' }}>
              <h4 className="kb-exam-title">{b.title}</h4>
              <span className="kb-tag blue">完成 {b.rate}%</span>
            </div>
            <div className="zm-track" style={{ margin: '10px 0 6px' }}>
              <div className="zm-fill" style={{ width: `${b.rate}%` }} />
            </div>
            <div className="kb-exam-meta">
              <span>已刷 {b.done}/{b.total} 题</span>
              <span>正确率 {b.accuracy}%</span>
            </div>
          </article>
        ))
      )}
    </>
  );
}
