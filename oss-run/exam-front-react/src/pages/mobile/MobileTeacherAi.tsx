/**
 * 教师端：AI 教学助手（支持提问指定查某位学员 + 全班学情/异常/错题逾期多维智能分析）
 */
import { useEffect, useState } from 'react';
import { RobotOutlined, SendOutlined, UserOutlined } from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';

interface ChatMsg {
  id: string;
  role: 'user' | 'ai';
  text?: string;
  report?: any;
}

const QUICK_PROMPTS = [
  '分析全班本周整体学情',
  '汇总全班高风险异常作答',
  '哪些同学有错题逾期或刷题落后？'
];

export default function MobileTeacherAi() {
  const nav = useNavigate();
  const loc = useLocation();
  const [members, setMembers] = useState<any[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [messages, setMessages] = useState<ChatMsg[]>([
    {
      id: 'welcome',
      role: 'ai',
      text: '点选学员或直接提问，快速分析全班与个人学情。'
    }
  ]);

  useEffect(() => {
    endpoints.v2TeacherMembers().then((r: any) => setMembers(r.items || [])).catch(() => {});
  }, []);

  const ask = async (question: string, studentId?: string) => {
    const q = question.trim();
    if (!q || loading) return;
    setMessages((prev) => [...prev, { id: `u_${Date.now()}`, role: 'user', text: q }]);
    setInput('');
    setLoading(true);
    try {
      const r = await endpoints.v2TeacherAiAsk({ question: q, studentId });
      setMessages((prev) => [...prev, { id: `a_${Date.now()}`, role: 'ai', report: r }]);
    } finally {
      setLoading(false);
    }
  };

  /* 支持从成员主页带参数直达单人 AI 诊断 */
  useEffect(() => {
    const params = new URLSearchParams(loc.search);
    const sid = params.get('studentId');
    const name = params.get('name');
    if (sid && name) {
      ask(`帮我详细分析学员 ${name} 的刷题、周考与异常情况`, sid);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loc.search]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingBottom: 64 }}>
      {/* 快捷提问与指定学员点选 */}
      <div className="m-card" style={{ padding: 12 }}>
        <div className="m-chips" style={{ margin: '0 0 8px' }}>
          {QUICK_PROMPTS.map((p) => (
            <button key={p} type="button" className="m-chip" onClick={() => ask(p)}>
              {p}
            </button>
          ))}
        </div>
        {members.length > 0 && (
          <div className="m-chips" style={{ margin: 0 }}>
            {members.map((m) => (
              <button
                key={m.userId}
                type="button"
                className="m-chip"
                onClick={() => ask(`查一下学员 ${m.realName} 的学习与考试情况`, m.userId)}
              >
                <UserOutlined style={{ marginRight: 4 }} />
                {m.realName}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 对话消息流 */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {messages.map((msg) =>
          msg.role === 'user' ? (
            <div key={msg.id} style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <div
                style={{
                  maxWidth: '82%',
                  background: '#1677ff',
                  color: '#fff',
                  padding: '10px 14px',
                  borderRadius: '14px 14px 4px 14px',
                  fontSize: 13.5,
                  lineHeight: 1.5
                }}
              >
                {msg.text}
              </div>
            </div>
          ) : (
            <div key={msg.id} className="m-card" style={{ margin: 0, padding: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
                <span className="kb-tag blue">
                  <RobotOutlined style={{ marginRight: 4 }} />
                  AI 学情助手
                </span>
                {msg.report?.title && <b style={{ fontSize: 14.5, color: '#111827' }}>{msg.report.title}</b>}
              </div>

              {msg.text && <div style={{ fontSize: 13.5, lineHeight: 1.65, color: '#374151' }}>{msg.text}</div>}

              {msg.report && (
                <>
                  <p style={{ margin: '0 0 10px', fontSize: 13.5, lineHeight: 1.6, color: '#374151' }}>{msg.report.summary}</p>
                  {(msg.report.metrics || []).length > 0 && (
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, textAlign: 'center', marginBottom: 10 }}>
                      {msg.report.metrics.map((m: any) => (
                        <div key={m.label} style={{ background: '#f5f8ff', borderRadius: 10, padding: '8px 4px' }}>
                          <b style={{ display: 'block', fontSize: 15, color: '#1677ff' }}>{m.value}</b>
                          <span style={{ fontSize: 10.5, color: '#6b788e' }}>{m.label}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {(msg.report.highlights || []).length > 0 && (
                    <div style={{ background: '#f8fafc', borderRadius: 10, padding: '10px 12px', fontSize: 12.5, lineHeight: 1.65, color: '#334155', marginBottom: 10 }}>
                      {msg.report.highlights.map((h: string, i: number) => (
                        <div key={i}>• {h}</div>
                      ))}
                    </div>
                  )}
                  {msg.report.advice && (
                    <div style={{ background: '#fff7ed', borderRadius: 10, padding: '9px 12px', fontSize: 12.5, color: '#9a3412', lineHeight: 1.55 }}>
                      <b>建议跟进：</b>
                      {msg.report.advice}
                    </div>
                  )}
                  {msg.report.studentId && (
                    <div style={{ marginTop: 10, textAlign: 'right' }}>
                      <button
                        type="button"
                        className="kb-pill-btn soft"
                        onClick={() => nav(`/teacher-members/${msg.report.studentId}`)}
                      >
                        进入该学员主页 →
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )
        )}
      </div>

      {/* 吸底提问输入框 */}
      <div
        style={{
          position: 'fixed',
          left: 0,
          right: 0,
          bottom: 'calc(60px + env(safe-area-inset-bottom))',
          maxWidth: 430,
          margin: '0 auto',
          background: '#ffffff',
          borderTop: '1px solid #eef2f7',
          padding: '8px 12px',
          display: 'flex',
          gap: 8,
          zIndex: 25
        }}
      >
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && ask(input)}
          placeholder="输入学员姓名或问题，如：查一下王思远"
          style={{
            flex: 1,
            height: 38,
            borderRadius: 999,
            border: '1px solid #e2e8f0',
            background: '#f5f7fa',
            padding: '0 14px',
            fontSize: 13.5,
            outline: 'none'
          }}
        />
        <button
          type="button"
          disabled={loading || !input.trim()}
          onClick={() => ask(input)}
          className="kb-pill-btn pri"
          style={{ height: 38, padding: '0 16px' }}
        >
          <SendOutlined />
          <span>发送</span>
        </button>
      </div>
    </div>
  );
}
