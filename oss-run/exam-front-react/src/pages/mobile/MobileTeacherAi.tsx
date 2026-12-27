/**
 * 教师端：AI 教学助手（DeepSeek 智能体 · 简洁对话式体验）
 *
 * 范围约束：仅回答教学 / 考试数据相关事务（学情、周考成绩、题库错题、异常作答、
 * 学员关注与提醒），天气、算术（1+1）、闲聊等非教学请求统一拒答。
 *
 * 交互（参考豆包）：
 * - 回答以纯文本呈现，隐藏模型/通道/思考过程等元信息，界面干净简洁
 * - 对话记录与会话 ID 持久化到本地，切到其他页面再返回仍保留上次对话
 * - 「新对话」：当前无提问时提示已在首页；已有对话时保留当前上下文并另开新对话，历史对话可随时切回
 * - 学情分析等工具调用过程收进可展开的「查看分析过程」
 * - 写操作（关注学员、发送提醒）展示确认卡片，教师确认后才生效
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloseCircleOutlined,
  DeleteOutlined,
  HistoryOutlined,
  LoadingOutlined,
  PlusOutlined,
  RobotOutlined,
  SendOutlined,
  TeamOutlined,
  UserOutlined
} from '@ant-design/icons';
import { App as AntApp, Drawer } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { aiMembers } from '../../api/aiChannel';
import { needsTeacherDataChannel } from '../../api/aiRouting';
import { getStoredUser } from '../../api/request';
import { aiReady, config } from '../../env';

interface StepItem {
  index?: number;
  tool?: string;
  label?: string;
  args?: any;
  status?: string;
  readonly?: boolean;
  summary?: string;
  durationMs?: number;
}

interface ActionItem {
  actionId: string;
  tool?: string;
  label?: string;
  description?: string;
  summary?: string;
  args?: any;
  status: 'pending' | 'submitting' | 'done' | 'rejected' | 'failed';
  resultText?: string;
}

interface ChatMsg {
  id: string;
  role: 'user' | 'ai';
  text?: string;
  report?: any;
  steps?: StepItem[];
  actions?: ActionItem[];
  planText?: string;
  streaming?: boolean;
  fallback?: boolean;
  fallbackSource?: 'offline' | 'server';
  fallbackReason?: string;
  fallbackReasonText?: string;
  /** 本次回答所用通道：general=服务端代理 DeepSeek 通用问答；server=服务端智能体（学情分析/工具调用） */
  channel?: 'general' | 'server';
  error?: string;
}

/** 已归档的一段对话（点「新对话」后保留的上下文） */
interface ChatConv {
  id: string;
  sessionId: string;
  title: string;
  updatedAt: number;
  messages: ChatMsg[];
}

const WELCOME_MSG: ChatMsg = {
  id: 'welcome',
  role: 'ai',
  text: '你好，我是 AI 教学助手。可以帮你分析学情、周考成绩、错题与异常作答，也可以解答教学相关问题。'
};

const QUICK_PROMPTS = [
  '分析全班本周整体学情',
  '汇总全班高风险异常作答',
  '哪些同学有错题逾期或刷题落后？',
  '本次周考成绩概况',
  '用通俗的话解释什么是零信任架构'
];

/* ==================== 对话本地持久化（支持多段对话） ==================== */

const CHAT_STORE_BASE = 'yj_teacher_ai_chat_v2';
const CHAT_STORE_LEGACY = 'yj_teacher_ai_chat_v1';
const MAX_PERSISTED_MESSAGES = 60;
const MAX_SAVED_CONVS = 20;

function chatUserKey(): string {
  try {
    const u: any = getStoredUser();
    return String(u?.id || u?.userId || u?.account || 'anon');
  } catch {
    return 'anon';
  }
}

function chatStoreKey(): string {
  return `${CHAT_STORE_BASE}:${chatUserKey()}`;
}

function newSessionId(): string {
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function newConvId(): string {
  return `conv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/** 清洗消息：中断的流式消息收敛为已结束，空壳消息丢弃，提交中的写操作恢复为待确认 */
function cleanMsgList(list: any): ChatMsg[] {
  const out: ChatMsg[] = [];
  if (!Array.isArray(list)) return out;
  for (const m of list) {
    if (!m || typeof m !== 'object' || (m.role !== 'user' && m.role !== 'ai')) continue;
    if (m.id === 'welcome') continue;
    if (m.role === 'user') {
      const text = String(m.text || '');
      if (text.trim()) out.push({ id: String(m.id || `u_${out.length}`), role: 'user', text });
      continue;
    }
    const ai: ChatMsg = { ...m, role: 'ai', streaming: false };
    if (Array.isArray(ai.actions)) {
      ai.actions = ai.actions.map((a: any) =>
        a && a.status === 'submitting' ? { ...a, status: 'pending' as const } : a
      );
    }
    const hasBody = Boolean(
      String(ai.text || '').trim() || ai.report || (ai.actions || []).length || ai.error
    );
    if (!hasBody) continue;
    out.push(ai);
  }
  return out.slice(-MAX_PERSISTED_MESSAGES);
}

/** 对话标题取首个提问的前 26 字 */
function convTitle(messages: ChatMsg[]): string {
  const first = messages.find((m) => m.role === 'user' && String(m.text || '').trim());
  const text = String(first?.text || '').replace(/\s+/g, ' ').trim();
  return text ? (text.length > 26 ? `${text.slice(0, 26)}…` : text) : '新对话';
}

function normalizeConv(raw: any): ChatConv | null {
  if (!raw || typeof raw !== 'object') return null;
  const messages = cleanMsgList(raw.messages);
  if (!messages.some((m) => m.role === 'user')) return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : newConvId(),
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : newSessionId(),
    title: String(raw.title || '').trim() || convTitle(messages),
    updatedAt: Number(raw.updatedAt) || Date.now(),
    messages
  };
}

interface RestoredChat {
  activeId: string;
  activeSessionId: string;
  messages: ChatMsg[];
  sessions: ChatConv[];
}

/** 读取本地对话（v2 多段对话；无 v2 时兼容迁移 v1 单段对话） */
function restoreChat(): RestoredChat | null {
  try {
    const raw = localStorage.getItem(chatStoreKey());
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const sessions = (Array.isArray(parsed.sessions) ? parsed.sessions : [])
          .map(normalizeConv)
          .filter(Boolean) as ChatConv[];
        const activeMessages = cleanMsgList(parsed.activeMessages);
        return {
          activeId: typeof parsed.activeId === 'string' && parsed.activeId ? parsed.activeId : newConvId(),
          activeSessionId:
            typeof parsed.activeSessionId === 'string' && parsed.activeSessionId
              ? parsed.activeSessionId
              : newSessionId(),
          messages: activeMessages.length ? [WELCOME_MSG, ...activeMessages] : [WELCOME_MSG],
          sessions: sessions.filter((c) => c.messages.length > 0).slice(0, MAX_SAVED_CONVS)
        };
      }
    }
    /* 兼容旧版（单段对话）数据 */
    const legacyRaw = localStorage.getItem(`${CHAT_STORE_LEGACY}:${chatUserKey()}`);
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      const messages = cleanMsgList(legacy?.messages);
      if (messages.length) {
        try {
          localStorage.removeItem(`${CHAT_STORE_LEGACY}:${chatUserKey()}`);
        } catch {
          /* ignore */
        }
        return {
          activeId: newConvId(),
          activeSessionId:
            typeof legacy?.sessionId === 'string' && legacy.sessionId ? legacy.sessionId : newSessionId(),
          messages: [WELCOME_MSG, ...messages],
          sessions: []
        };
      }
    }
  } catch {
    /* 数据损坏时按全新对话处理 */
  }
  return null;
}

/** 历史对话时间：今天显示时分，其余显示月-日 时:分 */
function convTimeText(ts: number): string {
  const d = new Date(Number(ts) || Date.now());
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return `今天 ${hh}:${mm}`;
  }
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}

/** 通用问答多轮上下文：只带最近 3 轮已完成消息（服务端会再清洗并限制长度） */
function buildChatHistory(list: ChatMsg[]): Array<{ role: 'user' | 'assistant'; content: string }> {
  return list
    .filter((m) => m.id !== 'welcome' && !m.streaming && !m.error)
    .slice(-6)
    .map((m) => ({
      role: (m.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
      content: String((m.role === 'user' ? m.text : m.report?.summary || m.text) || '').slice(0, 800)
    }))
    .filter((x) => x.content.trim().length > 0);
}

function stepIcon(status?: string) {
  if (status === 'running') return <LoadingOutlined style={{ color: '#1677ff' }} />;
  if (status === 'error') return <CloseCircleOutlined style={{ color: '#dc2626' }} />;
  if (status === 'pending_confirm') return <ClockCircleOutlined style={{ color: '#d97706' }} />;
  return <CheckCircleOutlined style={{ color: '#16a34a' }} />;
}

/** 合并服务端动作与本地状态：保留教师已确认/已取消的本地状态，只补充新动作 */
function mergeActions(prev: ActionItem[], incoming: any[]): ActionItem[] {
  if (!Array.isArray(incoming) || !incoming.length) return prev;
  const map = new Map(prev.map((a) => [a.actionId, a]));
  incoming.forEach((raw) => {
    if (!raw || !raw.actionId) return;
    if (!map.has(raw.actionId)) {
      map.set(raw.actionId, {
        actionId: raw.actionId,
        tool: raw.tool,
        label: raw.label,
        description: raw.description || raw.summary,
        args: raw.args,
        status: 'pending'
      });
    }
  });
  return Array.from(map.values());
}

/* ==================== 轻量文本渲染（豆包风：干净、少量排版） ==================== */

function renderInline(s: string): ReactNode[] {
  let text = String(s ?? '');
  /* 加粗标记落单时去掉多余的 **，避免界面露出原始符号 */
  if (((text.match(/\*\*/g) || []).length) % 2 === 1) {
    text = text.replace(/\*\*(?![\s\S]*\*\*)/, '');
  }
  return text
    .split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
    .filter(Boolean)
    .map((p, i) => {
      if (/^\*\*[^*]+\*\*$/.test(p)) return <strong key={i}>{p.slice(2, -2)}</strong>;
      if (/^`[^`]+`$/.test(p)) return <code key={i} className="tai-inline-code">{p.slice(1, -1)}</code>;
      return <span key={i}>{p}</span>;
    });
}

function RichText({ text, className }: { text: string; className?: string }) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let codeMode = false;
  /* 空行代表分段：下一块额外拉开间距，让一段一意的排版更明显 */
  let gapNext = false;
  lines.forEach((raw, idx) => {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(line)) {
      codeMode = !codeMode;
      return;
    }
    if (codeMode) {
      blocks.push(<div key={idx} className="tai-code-line">{raw}</div>);
      return;
    }
    if (!line.trim()) {
      gapNext = blocks.length > 0;
      return;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) return;
    const gapClass = gapNext ? ' gap' : '';
    const heading = line.match(/^\s*#{1,6}\s+(.*)$/);
    if (heading) {
      blocks.push(<div key={idx} className={`tai-md-h${gapClass}`}>{renderInline(heading[1])}</div>);
      gapNext = false;
      return;
    }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    if (bullet) {
      blocks.push(
        <div key={idx} className={`tai-md-li${gapClass}`}>
          <i>•</i>
          <span>{renderInline(bullet[1])}</span>
        </div>
      );
      gapNext = false;
      return;
    }
    const num = line.match(/^\s*(\d+)[.、)]\s+(.*)$/);
    if (num) {
      blocks.push(
        <div key={idx} className={`tai-md-li num${gapClass}`}>
          <i>{num[1]}.</i>
          <span>{renderInline(num[2])}</span>
        </div>
      );
      gapNext = false;
      return;
    }
    blocks.push(<p key={idx} className={`tai-md-p${gapClass}`}>{renderInline(line)}</p>);
    gapNext = false;
  });
  return <div className={`tai-md${className ? ` ${className}` : ''}`}>{blocks}</div>;
}

export default function MobileTeacherAi() {
  const nav = useNavigate();
  const loc = useLocation();
  const { message } = AntApp.useApp();
  const [members, setMembers] = useState<any[]>([]);
  const [showMembers, setShowMembers] = useState(false);
  /** 混合模式 AI 通道状态：在线 / 本地规则降级 / 正在连接 */
  const [aiMode, setAiMode] = useState<'checking' | 'online' | 'basic'>(
    !config.offlineDemo || aiReady ? 'checking' : 'basic'
  );
  const [notice, setNotice] = useState('');
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);

  const restoredRef = useRef<RestoredChat | null | undefined>(undefined);
  if (restoredRef.current === undefined) restoredRef.current = restoreChat();
  const [activeId, setActiveId] = useState<string>(() => restoredRef.current?.activeId || newConvId());
  const [sessions, setSessions] = useState<ChatConv[]>(() => restoredRef.current?.sessions || []);
  const [messages, setMessages] = useState<ChatMsg[]>(() => restoredRef.current?.messages || [WELCOME_MSG]);
  const [historyOpen, setHistoryOpen] = useState(false);

  /** 同一会话内多轮共享上下文；后端 30 分钟过期，仅保存问题与报告摘要；随对话一起持久化 */
  const sessionIdRef = useRef(restoredRef.current?.activeSessionId || newSessionId());
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const sessionsRef = useRef<ChatConv[]>(sessions);
  sessionsRef.current = sessions;
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const messagesRef = useRef<ChatMsg[]>(messages);
  messagesRef.current = messages;

  const persistNow = () => {
    try {
      const key = chatStoreKey();
      const activeMessages = messagesRef.current
        .filter((m) => m.id !== 'welcome')
        .slice(-MAX_PERSISTED_MESSAGES)
        .map((m) => ({ ...m, streaming: false }));
      const savedSessions = sessionsRef.current.slice(0, MAX_SAVED_CONVS);
      if (!activeMessages.length && !savedSessions.length) {
        localStorage.removeItem(key);
        return;
      }
      localStorage.setItem(
        key,
        JSON.stringify({
          version: 2,
          activeId: activeIdRef.current,
          activeSessionId: sessionIdRef.current,
          activeMessages,
          sessions: savedSessions,
          savedAt: Date.now()
        })
      );
    } catch {
      /* 隐私模式或存储已满时忽略，不影响正常对话 */
    }
  };

  /** 把当前对话打包成可保留的历史对话（含中断中的流式内容）；没有提问时返回 null */
  const archiveCurrent = (): ChatConv | null => {
    const list = messagesRef.current
      .filter((m) => m.id !== 'welcome')
      .slice(-MAX_PERSISTED_MESSAGES)
      .map((m) => ({ ...m, streaming: false }));
    if (!list.some((m) => m.role === 'user')) return null;
    return {
      id: activeIdRef.current,
      sessionId: sessionIdRef.current,
      title: convTitle(list),
      updatedAt: Date.now(),
      messages: list
    };
  };

  useEffect(() => {
    let cancelled = false;
    const loadMembers = async () => {
      /* 在线 Web 形态：教师 AI 直接走 BFF（服务端调用 DeepSeek），无需离线 AI 通道，状态按在线展示 */
      if (!config.offlineDemo) {
        try {
          const r: any = await endpoints.v2TeacherMembers();
          if (cancelled) return;
          setMembers(r?.items || []);
          setAiMode('online');
          setNotice('');
        } catch (err: any) {
          if (cancelled) return;
          setMembers([]);
          setAiMode('basic');
          const msg = String(err?.message || '学员名单加载失败').slice(0, 120);
          setNotice(`学员名单加载失败（${msg}），请刷新重试`);
          console.warn('[teacher-ai] 学员名单加载失败：', msg);
        }
        return;
      }
      /* 混合模式：在线 AI 可用时学员列表走在线接口（userId 与在线 AI 工具身份一致） */
      if (aiReady) {
        setAiMode('checking');
        try {
          const items = await Promise.race([
            aiMembers(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('members timeout')), 5000))
          ]);
          if (cancelled) return;
          setMembers(Array.isArray(items) ? items : []);
          setAiMode('online');
          setNotice('');
          return;
        } catch (err: any) {
          /* 在线名单不可用：记录原因、回退离线名单并进入基础模式 */
          const msg = String(err?.message || '在线 AI 暂不可用').slice(0, 120);
          console.warn('[teacher-ai] 在线 AI 初始化失败，切换基础模式：', msg);
          if (!cancelled) setNotice(`在线 AI 暂不可用（${msg}），当前使用基础模式`);
        }
      }
      try {
        const r: any = await endpoints.v2TeacherMembers();
        if (!cancelled) setMembers(r?.items || []);
      } catch {
        if (!cancelled) setMembers([]);
      }
      if (!cancelled) {
        setAiMode('basic');
        if (config.offlineDemo && !aiReady) {
          setNotice('当前离线包未配置可用的在线 AI 服务地址，仅使用本地规则（基础模式）');
        }
      }
    };
    loadMembers();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      persistNow();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /* 对话/会话列表变更后防抖落盘，避免流式逐字写入过于频繁 */
  useEffect(() => {
    const timer = window.setTimeout(persistNow, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, sessions, activeId]);

  useEffect(() => {
    if (endRef.current && typeof endRef.current.scrollIntoView === 'function') {
      endRef.current.scrollIntoView({ block: 'end' });
    }
  }, [messages]);

  /** 新对话：当前还没有任何提问时提示已在新页面；已有提问时保留当前上下文，另开一段全新对话 */
  const newChat = () => {
    if (!messagesRef.current.some((m) => m.role === 'user')) {
      message.info('当前已是新对话页面');
      return;
    }
    const archived = archiveCurrent();
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    if (archived) {
      setSessions((prev) => [archived, ...prev.filter((x) => x.id !== archived.id)].slice(0, MAX_SAVED_CONVS));
    }
    setActiveId(newConvId());
    sessionIdRef.current = newSessionId();
    setMessages([WELCOME_MSG]);
    setInput('');
    setShowMembers(false);
    setHistoryOpen(false);
  };

  /** 切回某段历史对话：当前对话同样自动归档保留 */
  const switchConversation = (targetId: string) => {
    if (targetId === activeIdRef.current) {
      setHistoryOpen(false);
      return;
    }
    const target = sessionsRef.current.find((x) => x.id === targetId);
    if (!target) return;
    const archived = archiveCurrent();
    abortRef.current?.abort();
    abortRef.current = null;
    setLoading(false);
    const next = [
      ...(archived ? [archived] : []),
      ...sessionsRef.current.filter((x) => x.id !== targetId && x.id !== activeIdRef.current)
    ].slice(0, MAX_SAVED_CONVS);
    setSessions(next);
    setActiveId(target.id);
    sessionIdRef.current = target.sessionId;
    setMessages([WELCOME_MSG, ...target.messages.map((m) => ({ ...m, streaming: false }))]);
    setInput('');
    setShowMembers(false);
    setHistoryOpen(false);
  };

  const deleteConversation = (id: string) => {
    setSessions((prev) => prev.filter((x) => x.id !== id));
  };

  const ask = async (question: string, studentId?: string) => {
    const q = question.trim();
    if (!q || loading) return;
    const aiId = `a_${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      { id: `u_${Date.now()}`, role: 'user', text: q },
      { id: aiId, role: 'ai', steps: [], actions: [], streaming: true, planText: '' }
    ]);
    setInput('');
    setLoading(true);
    const ac = new AbortController();
    abortRef.current = ac;
    const update = (fn: (m: ChatMsg) => ChatMsg) =>
      setMessages((prev) => prev.map((m) => (m.id === aiId ? fn(m) : m)));

    const historySnapshot = messages;
    try {
      /* 双通道（均由服务端代理调用 DeepSeek，客户端只提交问题与最近对话，不接触任何 Key）：
         - 通用教学问答 → /teacher/ai-chat/stream：服务端用本地 Key 调模型并流式回传 delta；
         - 学情分析 / 工具调用 / 写操作确认 → /teacher/ai-agent/stream：服务端智能体。 */
      const memberNames = members.map((m: any) => m?.realName).filter(Boolean);
      const useGeneral = !needsTeacherDataChannel(q, studentId, memberNames);
      if (useGeneral) {
        let done = false;
        let streamError = '';
        update((m) => ({ ...m, channel: 'general' }));
        await endpoints.v2TeacherAiChatStream(
          {
            question: q,
            history: buildChatHistory(historySnapshot),
            sessionId: sessionIdRef.current
          },
          (event, data) => {
            if (event === 'meta') {
              const offlineFallback = data?.source === 'offline';
              const isFallback = Boolean(data?.fallback) || offlineFallback;
              update((m) => ({
                ...m,
                channel: 'general',
                fallback: isFallback,
                fallbackSource: offlineFallback ? 'offline' : undefined,
                fallbackReason: data?.fallbackReason || '',
                fallbackReasonText: data?.fallbackReasonText || data?.fallbackReason || ''
              }));
              if (offlineFallback) {
                setAiMode('basic');
                setNotice(String(data?.fallbackReason || '离线演示模式'));
              } else {
                setAiMode('online');
                setNotice('');
              }
            } else if (event === 'delta') {
              const delta = typeof data?.text === 'string' ? data.text : '';
              if (delta) update((m) => ({ ...m, channel: 'general', text: (m.text || '') + delta }));
            } else if (event === 'final') {
              const result = data || {};
              if (result.text || result.planText || result.model) {
                done = true;
                const fallback = Boolean(result.fallback);
                update((m) => ({
                  ...m,
                  streaming: false,
                  channel: 'general',
                  text: String(result.text || m.text || ''),
                  fallback: fallback || Boolean(m.fallback),
                  fallbackReason: result.fallbackReason || m.fallbackReason || '',
                  fallbackReasonText:
                    result.fallbackReasonText || result.fallbackReason || m.fallbackReasonText || m.fallbackReason || '',
                  report: undefined,
                  error: undefined
                }));
                if (fallback) {
                  setAiMode('basic');
                  if (result.fallbackReason) setNotice(String(result.fallbackReason));
                } else {
                  setAiMode('online');
                  setNotice('');
                }
              }
            } else if (event === 'error') {
              streamError = String(data?.message || 'AI 服务暂时不可用，请稍后重试');
            }
          },
          ac.signal
        );
        if (done) return;
        if (ac.signal.aborted) {
          update((m) => ({ ...m, streaming: false }));
          return;
        }
        update((m) => ({ ...m, streaming: false, error: streamError || 'AI 未返回结果，请重试' }));
        return;
      }

      update((m) => ({ ...m, channel: 'server' }));
      await endpoints.v2TeacherAiAgentStream(
        { question: q, studentId, sessionId: sessionIdRef.current },
        (event, data) => {
          if (event === 'meta') {
            const offlineFallback = data?.source === 'offline';
            const isFallback = Boolean(data?.fallback);
            const fbSource: 'offline' | 'server' | undefined = offlineFallback
              ? 'offline'
              : isFallback
                ? 'server'
                : undefined;
            if (offlineFallback) {
              setAiMode('basic');
              setNotice(String(data?.fallbackReason || '在线 AI 暂不可用，已切换基础模式'));
              /* 降级后学员名单同步切回离线演示名单，后续点选学员的 userId 与本地规则一致 */
              endpoints
                .v2TeacherMembers()
                .then((r: any) => setMembers(r?.items || []))
                .catch(() => {});
            } else if (isFallback) {
              /* 服务端模型未就绪 / 上游异常，后端已用服务端规则兜底：同样明确告知教师 */
              setAiMode('basic');
              setNotice(String(data?.fallbackReasonText || '在线 AI 模型暂不可用，已切换服务端基础规则'));
            } else {
              setAiMode('online');
              setNotice('');
            }
            update((m) => ({
              ...m,
              streaming: true,
              fallback: isFallback,
              fallbackSource: fbSource,
              fallbackReason: data?.fallbackReason || '',
              fallbackReasonText: data?.fallbackReasonText || data?.fallbackReason || '',
              // 智能体中途失败转降级时，重置执行轨迹，避免新报告与旧步骤混杂
              steps: isFallback ? [] : m.steps,
              actions: isFallback ? [] : m.actions,
              error: undefined
            }));
          } else if (event === 'plan') {
            update((m) => ({ ...m, planText: data?.text || m.planText }));
          } else if (event === 'step_start') {
            update((m) => {
              const steps = (m.steps || []).filter((s) => s.index !== data?.index);
              steps.push({
                index: data?.index,
                tool: data?.tool,
                label: data?.label,
                args: data?.args,
                readonly: data?.readonly,
                status: 'running'
              });
              steps.sort((a, b) => (a.index || 0) - (b.index || 0));
              return { ...m, steps };
            });
          } else if (event === 'step_end') {
            update((m) => ({
              ...m,
              steps: (m.steps || []).map((s) =>
                s.index === data?.index
                  ? {
                      ...s,
                      status: data?.ok ? (data?.pendingConfirm ? 'pending_confirm' : 'done') : 'error',
                      summary: data?.summary,
                      durationMs: data?.durationMs,
                      readonly: data?.readonly
                    }
                  : s
              )
            }));
          } else if (event === 'action_required') {
            update((m) => {
              if (!data || !data.actionId) return m;
              const actions = [...(m.actions || [])];
              if (!actions.some((a) => a.actionId === data.actionId)) {
                actions.push({
                  actionId: data.actionId,
                  tool: data.tool,
                  label: data.label,
                  description: data.description || data.summary,
                  summary: data.summary,
                  args: data.args,
                  status: 'pending'
                });
              }
              return { ...m, actions };
            });
          } else if (event === 'final') {
            const result = data || {};
            update((m) => ({
              ...m,
              streaming: false,
              report: result.report || m.report,
              planText: m.planText || result.planText || '',
              fallback: Boolean(result.fallback) || Boolean(m.fallback),
              fallbackReason:
                m.fallbackSource === 'offline' && m.fallbackReason
                  ? m.fallbackReason
                  : result.fallbackReason || m.fallbackReason || '',
              fallbackReasonText:
                result.fallbackReasonText || result.fallbackReason || m.fallbackReasonText || m.fallbackReason || '',
              steps:
                Array.isArray(result.steps) && result.steps.length
                  ? result.steps.map((s: any) => ({ ...s }))
                  : m.steps || [],
              actions: mergeActions(m.actions || [], result.actions || []),
              error: undefined
            }));
          } else if (event === 'error') {
            update((m) => ({
              ...m,
              streaming: false,
              error: data?.message || 'AI 助手执行异常，请稍后重试'
            }));
          }
        },
        ac.signal
      );
      update((m) =>
        m.streaming ? { ...m, streaming: false, error: m.report ? undefined : 'AI 助手未返回结果，请重试' } : m
      );
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        update((m) => ({ ...m, streaming: false }));
        return;
      }
      update((m) => ({
        ...m,
        streaming: false,
        error: err?.message || 'AI 助手请求失败，请重试'
      }));
    } finally {
      setLoading(false);
      abortRef.current = null;
    }
  };

  const handleAction = async (msgId: string, actionId: string, kind: 'confirm' | 'reject') => {
    const patchAction = (patch: (a: ActionItem) => ActionItem) =>
      setMessages((prev) =>
        prev.map((m) =>
          m.id === msgId
            ? { ...m, actions: (m.actions || []).map((a) => (a.actionId === actionId ? patch(a) : a)) }
            : m
        )
      );
    patchAction((a) => ({ ...a, status: 'submitting', resultText: '' }));
    try {
      const r: any =
        kind === 'confirm'
          ? await endpoints.v2TeacherAiConfirmAction(actionId)
          : await endpoints.v2TeacherAiRejectAction(actionId);
      patchAction((a) => ({
        ...a,
        status: kind === 'confirm' ? 'done' : 'rejected',
        resultText: r?.summary || (kind === 'confirm' ? '已执行' : '已取消该操作')
      }));
    } catch (err: any) {
      patchAction((a) => ({
        ...a,
        status: 'failed',
        resultText: err?.message || '操作失败，请重试'
      }));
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

  const aiStatusShort =
    aiMode === 'online' ? 'DeepSeek 在线' : aiMode === 'checking' ? '连接中…' : '基础模式';

  const hasUserMessage = messages.some((m) => m.role === 'user');

  const renderAgentAnswer = (msg: ChatMsg) => {
    const runningStep = (msg.steps || []).find((s) => s.status === 'running');
    const steps = msg.steps || [];
    return (
      <>
        {msg.streaming && !msg.report && (
          <div className="tai-agent-progress">
            <LoadingOutlined spin />
            <span>
              {runningStep?.label
                ? `正在查询：${runningStep.label}`
                : msg.planText || '正在分析数据…'}
            </span>
          </div>
        )}

        {msg.report && msg.report.mode === 'out_of_scope' ? (
          <RichText text={String(msg.report.summary || '')} />
        ) : msg.report ? (
          <div className="tai-report">
            {msg.report.title && <div className="tai-report-title">{msg.report.title}</div>}
            {msg.report.summary && <RichText text={String(msg.report.summary)} className="tai-report-summary" />}
            {(msg.report.metrics || []).length > 0 && (
              <div className="tai-metrics">
                {msg.report.metrics.map((m: any) => (
                  <div key={m.label} className="tai-metric">
                    <b className={String(m.value || '').length > 5 ? 'long' : undefined}>{m.value}</b>
                    <span>{m.label}</span>
                  </div>
                ))}
              </div>
            )}
            {(msg.report.highlights || []).length > 0 && (
              <div className="tai-highlights">
                <div className="tai-block-label">关键发现</div>
                {msg.report.highlights.map((h: string, i: number) => (
                  <div key={i} className="tai-md-li">
                    <i>•</i>
                    <span>{renderInline(h)}</span>
                  </div>
                ))}
              </div>
            )}
            {msg.report.advice && (
              <div className="tai-advice">
                <b>建议</b>
                <span>{renderInline(String(msg.report.advice))}</span>
              </div>
            )}
            {msg.report.studentId && (
              <button
                type="button"
                className="tai-link-btn"
                onClick={() => nav(`/teacher-members/${msg.report.studentId}`)}
              >
                进入该学员主页 →
              </button>
            )}
          </div>
        ) : null}

        {!!steps.length && (
          <details className="tai-steps" open={msg.streaming ? true : undefined}>
            <summary>
              {msg.streaming ? `分析中（${steps.length} 步）` : `查看分析过程（${steps.length} 步）`}
            </summary>
            <div className="tai-steps-body">
              {steps.map((s, i) => (
                <div key={`${s.index ?? i}_${s.tool || ''}`} className="tai-step">
                  <span className="tai-step-ic">{stepIcon(s.status)}</span>
                  <div className="tai-step-main">
                    <div className="tai-step-title">
                      <b>{s.label || s.tool}</b>
                      {s.readonly === false && <em>写操作 · 待确认</em>}
                    </div>
                    {s.summary && <div className="tai-step-sum">{s.summary}</div>}
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}

        {(msg.actions || []).length > 0 && (
          <div className="tai-actions">
            {(msg.actions || []).map((a) => (
              <div key={a.actionId} className="tai-action">
                <div className="tai-action-title">待确认操作 · {a.label || a.tool}</div>
                <div className="tai-action-desc">{a.description || a.summary}</div>
                {(a.status === 'pending' || a.status === 'submitting') && (
                  <div className="tai-action-btns">
                    <button
                      type="button"
                      className="kb-pill-btn pri"
                      disabled={a.status === 'submitting'}
                      onClick={() => handleAction(msg.id, a.actionId, 'confirm')}
                    >
                      {a.status === 'submitting' ? '处理中…' : '确认执行'}
                    </button>
                    <button
                      type="button"
                      className="kb-pill-btn soft"
                      disabled={a.status === 'submitting'}
                      onClick={() => handleAction(msg.id, a.actionId, 'reject')}
                    >
                      取消
                    </button>
                  </div>
                )}
                {a.status === 'done' && <div className="tai-action-done">已执行：{a.resultText || '操作成功'}</div>}
                {a.status === 'rejected' && <div className="tai-action-muted">已取消该操作</div>}
                {a.status === 'failed' && <div className="tai-action-fail">{a.resultText || '操作失败，请重试'}</div>}
              </div>
            ))}
          </div>
        )}

        {msg.error && <div className="tai-error">{msg.error}</div>}
      </>
    );
  };

  return (
    <div className="tai-page">
      {/* 顶部工具条：模型状态 + 历史对话 + 新对话（页面标题由全局顶栏展示，避免重复） */}
      <div className="tai-toolbar">
        <span className={`tai-status ${aiMode}`}>
          <i />
          {aiStatusShort}
        </span>
        <div className="tai-toolbar-actions">
          {sessions.length > 0 && (
            <button
              type="button"
              className="tai-hist-btn"
              aria-label={`历史对话 ${sessions.length} 段`}
              onClick={() => setHistoryOpen(true)}
            >
              <HistoryOutlined />
              历史对话
              <i>{sessions.length}</i>
            </button>
          )}
          <button type="button" className="tai-new-btn" onClick={newChat}>
            <PlusOutlined />
            新对话
          </button>
        </div>
      </div>

      {notice && (
        <div className="tai-notice" title={notice}>
          {notice}
        </div>
      )}

      {/* 开场：快捷提问 + 按学员提问（有对话后自动收起，保持页面干净） */}
      {!hasUserMessage && (
        <div className="tai-starter">
          <div className="tai-starter-label">你可以这样问</div>
          <div className="tai-prompts">
            {QUICK_PROMPTS.map((p) => (
              <button key={p} type="button" className="tai-prompt" onClick={() => ask(p)}>
                {p}
              </button>
            ))}
          </div>
          {members.length > 0 && (
            <>
              <button type="button" className="tai-members-toggle" onClick={() => setShowMembers((v) => !v)}>
                <TeamOutlined />
                {showMembers ? '收起学员列表' : '按学员提问'}
              </button>
              {showMembers && (
                <div className="tai-members">
                  {members.map((m) => (
                    <button
                      key={m.userId}
                      type="button"
                      className="tai-prompt"
                      onClick={() => ask(`查一下学员 ${m.realName} 的学习与考试情况`, m.userId)}
                    >
                      <UserOutlined />
                      {m.realName}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 对话消息流 */}
      <div className="tai-thread">
        {messages.map((msg) =>
          msg.role === 'user' ? (
            <div key={msg.id} className="tai-row user">
              <div className="tai-user-bubble">{msg.text}</div>
            </div>
          ) : (
            <div key={msg.id} className="tai-row ai">
              <span className="tai-avatar sm">
                <RobotOutlined />
              </span>
              <div className="tai-ai-body">
                {msg.fallback && (msg.fallbackReasonText || msg.fallbackReason) && (
                  <div className="tai-fallback-note">{msg.fallbackReasonText || msg.fallbackReason}</div>
                )}
                {msg.channel === 'server' || msg.report || (msg.steps || []).length || (msg.actions || []).length ? (
                  renderAgentAnswer(msg)
                ) : (
                  <>
                    {msg.text ? (
                      <RichText text={msg.text} />
                    ) : msg.streaming ? (
                      <div className="tai-thinking">
                        <i />
                        <i />
                        <i />
                      </div>
                    ) : null}
                    {msg.error && <div className="tai-error">{msg.error}</div>}
                  </>
                )}
              </div>
            </div>
          )
        )}
        <div ref={endRef} className="tai-end" />
      </div>

      {/* 吸底输入条 */}
      <div className="tai-composer">
        <div className="tai-composer-inner">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                ask(input);
              }
            }}
            placeholder="发消息给 AI 教学助手…"
            aria-label="向 AI 教学助手提问"
          />
          <button
            type="button"
            className="tai-send"
            disabled={loading || !input.trim()}
            onClick={() => ask(input)}
            aria-label={loading ? 'AI 正在回答' : '发送'}
          >
            {loading ? <LoadingOutlined spin /> : <SendOutlined />}
          </button>
        </div>
      </div>

      {/* 历史对话：点「新对话」后保留的上下文都在这里，可随时切回或删除 */}
      <Drawer
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        placement="bottom"
        height="auto"
        title="历史对话"
        rootClassName="tai-history-drawer"
        styles={{ body: { padding: '4px 14px calc(18px + env(safe-area-inset-bottom))' } }}
      >
        <div className="tai-history-tip">当前对话在切换到历史时会自动保留，可随时来回切换。</div>
        <div className="tai-history-list">
          {[...sessions]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((c) => (
              <div
                key={c.id}
                className="tai-history-item"
                role="button"
                tabIndex={0}
                onClick={() => switchConversation(c.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    switchConversation(c.id);
                  }
                }}
              >
                <div className="tai-history-main">
                  <b>{c.title}</b>
                  <span>
                    {convTimeText(c.updatedAt)} · {c.messages.filter((m) => m.role === 'user').length} 个提问
                  </span>
                </div>
                <button
                  type="button"
                  className="tai-history-del"
                  aria-label={`删除对话：${c.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    deleteConversation(c.id);
                  }}
                >
                  <DeleteOutlined />
                </button>
              </div>
            ))}
          {sessions.length === 0 && <div className="tai-history-empty">暂无历史对话</div>}
        </div>
      </Drawer>
    </div>
  );
}
