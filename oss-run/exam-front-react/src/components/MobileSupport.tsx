/**
 * 反馈问题（学生端 / 教师端 → 管理员端）
 *
 * - SupportLauncher：学生端首页、教师端首页（顶部标题栏右上角）「反馈问题」入口；提交问题反馈给管理员，并查看管理员回复；
 * - AdminFeedbackInbox：管理员端首页右上角「反馈问题」入口；展示全部反馈、未读红点、标记已读与回复。
 *
 * 数据链路：POST /api/v1/v2/feedback（任意已登录用户）→ 管理员 GET /api/v1/v2/admin/feedback；
 * 管理员回复 POST /api/v1/v2/admin/feedback/:id/reply → 用户 GET /api/v1/v2/feedback/mine。
 * 离线演示包由 offlineDemo.ts 本地持久化同一组接口；混合包命中在线同步并附带离线登录用户身份
 * （X-YJ-Actor，见 api/hybridActor.ts），在线失败自动回退本地。
 */
import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Drawer } from 'antd';
import { MessageOutlined, SendOutlined } from '@ant-design/icons';
import { endpoints } from '../api';
import { useSyncRefresh } from '../contexts/sync';
import { formatDateTime } from '../utils/format';

const CATEGORIES = ['账号登录', '题库/试卷问题', '考试异常', '功能建议', '其他'];
const MAX_LEN = 500;

interface MineResp {
  items: any[];
  unreadReplyCount: number;
}

/* ———————————————————————————— 学生 / 教师入口 ———————————————————————————— */

export function SupportLauncher() {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [mine, setMine] = useState<MineResp | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [category, setCategory] = useState(CATEGORIES[0]);
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);

  const loadMine = async () => {
    setLoadError(false);
    try {
      const r: any = await endpoints.v2MyFeedback();
      setMine({ items: Array.isArray(r?.items) ? r.items : [], unreadReplyCount: Number(r?.unreadReplyCount) || 0 });
    } catch {
      setLoadError(true);
    }
  };

  useEffect(() => {
    void loadMine();
  }, []);

  /* 管理员回复后实时刷新我的反馈与未读提醒 */
  useSyncRefresh(['feedback.replied'], () => {
    void loadMine();
  }, 300);

  const unread = mine?.unreadReplyCount || 0;

  const openDrawer = () => {
    setOpen(true);
    void loadMine();
  };

  /* 打开抽屉看到回复后清除未读红点 */
  useEffect(() => {
    if (!open || unread <= 0) return;
    endpoints
      .v2ReadMyFeedbackReplies()
      .then(() => {
        setMine((prev) =>
          prev
            ? { items: prev.items.map((x) => (x.reply ? { ...x, replyRead: true } : x)), unreadReplyCount: 0 }
            : prev
        );
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, unread]);

  const submit = async () => {
    const text = content.trim();
    if (text.length < 2) {
      message.warning('请填写至少 2 个字的反馈内容');
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      await endpoints.v2SubmitFeedback({ content: text, category });
      message.success('已提交给管理员，回复会显示在这里');
      setContent('');
      await loadMine();
    } catch (e: any) {
      message.error(e?.message || '反馈提交失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  };

  const items = mine?.items || [];

  return (
    <>
      <button
        type="button"
        className="support-btn"
        onClick={openDrawer}
        aria-label="反馈问题"
      >
        <MessageOutlined aria-hidden />
        <span>反馈问题</span>
        {unread > 0 && <i className="support-badge">{unread > 9 ? '9+' : unread}</i>}
      </button>

      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom"
        height="86%"
        title="反馈问题"
        rootClassName="support-drawer"
        styles={{ body: { padding: '12px 14px calc(20px + env(safe-area-inset-bottom))' } }}
      >
        <div className="support-intro">反馈你在使用中遇到的问题，管理员会在这里回复你。</div>

        <div className="support-chips" role="group" aria-label="问题类型">
          {CATEGORIES.map((c) => (
            <button
              key={c}
              type="button"
              className={`support-chip${category === c ? ' on' : ''}`}
              onClick={() => setCategory(c)}
              aria-pressed={category === c}
            >
              {c}
            </button>
          ))}
        </div>

        <div className="support-form">
          <textarea
            className="support-textarea"
            value={content}
            maxLength={MAX_LEN}
            rows={4}
            placeholder="请描述遇到的问题（如登录异常、题库打不开、答案有误、考试中断等）"
            aria-label="反馈内容"
            onChange={(e) => setContent(e.target.value)}
          />
          <div className="support-form-foot">
            <span>{content.length}/{MAX_LEN}</span>
            <button
              type="button"
              className="support-submit"
              disabled={busy || content.trim().length < 2}
              onClick={submit}
            >
              <SendOutlined aria-hidden /> {busy ? '提交中…' : '提交反馈'}
            </button>
          </div>
        </div>

        <div className="support-history-hd">
          <b>我的反馈</b>
          <span>{items.length > 0 ? `共 ${items.length} 条` : ''}</span>
        </div>

        {mine === null && loadError ? (
          <div className="support-empty">
            反馈记录加载失败
            <button type="button" className="support-link-btn" onClick={() => void loadMine()}>
              重试
            </button>
          </div>
        ) : mine === null ? (
          <div className="support-empty">正在加载反馈记录…</div>
        ) : items.length === 0 ? (
          <div className="support-empty">还没有提交过反馈，有问题可以随时告诉我们。</div>
        ) : (
          <div className="support-list">
            {items.map((item) => (
              <article key={item.id} className={`support-item mine${item.reply ? ' replied' : ''}`}>
                <div className="support-item-top">
                  <span className="support-cat-tag">{item.category || '其他'}</span>
                  <time>{formatDateTime(item.createdAt)}</time>
                </div>
                <p className="support-item-content">{item.content}</p>
                <div className="support-item-state">
                  <span className={`support-state-tag${item.reply ? ' done' : ''}`}>
                    {item.reply ? '管理员已回复' : '待管理员处理'}
                  </span>
                </div>
                {item.reply && (
                  <div className="support-reply-bubble">
                    <b>管理员回复</b>
                    <span>{item.reply}</span>
                    <time>{formatDateTime(item.repliedAt)}</time>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </Drawer>
    </>
  );
}

/* ———————————————————————————— 管理员端反馈问题收件箱 ———————————————————————————— */

type InboxFilter = 'all' | 'unread' | 'replied';

export function AdminFeedbackInbox() {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ unreadCount: number; items: any[] } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [busyId, setBusyId] = useState('');
  const [replyFor, setReplyFor] = useState('');
  const [replyText, setReplyText] = useState('');

  const load = async () => {
    setLoadError(false);
    try {
      const r: any = await endpoints.v2AdminFeedback();
      setData({ unreadCount: Number(r?.unreadCount) || 0, items: Array.isArray(r?.items) ? r.items : [] });
    } catch {
      setLoadError(true);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  /* 学生/教师提交新反馈或管理员其他设备处理反馈后，实时刷新未读与列表 */
  useSyncRefresh(['feedback.created', 'feedback.updated'], () => {
    void load();
  }, 250);

  /* 抽屉打开期间定时兜底轮询（同步长连接抖动/离线混合包首次订阅未就绪时也能及时收到新反馈） */
  useEffect(() => {
    if (!open) return;
    void load();
    const timer = setInterval(() => {
      if (!document.hidden) void load();
    }, 8000);
    return () => clearInterval(timer);
  }, [open]);

  const unread = data?.unreadCount || 0;
  const all = data?.items || [];

  const items = useMemo(() => {
    if (filter === 'unread') return all.filter((x) => !x.read);
    if (filter === 'replied') return all.filter((x) => !!x.reply);
    return all;
  }, [all, filter]);

  const markRead = async (item: any) => {
    if (item.read || busyId) return;
    setBusyId(item.id);
    try {
      await endpoints.v2ReadAdminFeedback(item.id);
      await load();
    } catch (e: any) {
      message.error(e?.message || '标记已读失败，请重试');
    } finally {
      setBusyId('');
    }
  };

  const startReply = (item: any) => {
    if (replyFor === item.id) {
      setReplyFor('');
      setReplyText('');
      return;
    }
    setReplyFor(item.id);
    setReplyText(String(item.reply || ''));
  };

  const submitReply = async (item: any) => {
    const text = replyText.trim();
    if (!text) {
      message.warning('请输入回复内容');
      return;
    }
    if (busyId) return;
    setBusyId(item.id);
    try {
      await endpoints.v2ReplyAdminFeedback(item.id, text);
      message.success('回复已发送给该用户');
      setReplyFor('');
      setReplyText('');
      await load();
    } catch (e: any) {
      message.error(e?.message || '回复失败，请稍后重试');
    } finally {
      setBusyId('');
    }
  };

  return (
    <>
      <button type="button" className="support-btn admin" onClick={() => setOpen(true)} aria-label="反馈问题">
        <MessageOutlined aria-hidden />
        <span>反馈问题</span>
        {unread > 0 && <i className="support-badge">{unread > 99 ? '99+' : unread}</i>}
      </button>

      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom"
        height="88%"
        title="反馈问题"
        rootClassName="support-drawer"
        styles={{ body: { padding: '12px 14px calc(20px + env(safe-area-inset-bottom))' } }}
      >
        <div className="support-inbox-top">
          <span>学生 / 教师反馈的问题会汇总到这里</span>
          <span className={`support-state-tag${unread > 0 ? '' : ' done'}`}>
            {unread > 0 ? `${unread} 条未读` : '全部已读'}
          </span>
        </div>

        <div className="support-chips" role="group" aria-label="筛选反馈问题">
          {(
            [
              ['all', `全部 ${all.length}`],
              ['unread', `未读 ${all.filter((x) => !x.read).length}`],
              ['replied', `已回复 ${all.filter((x) => !!x.reply).length}`]
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`support-chip${filter === key ? ' on' : ''}`}
              onClick={() => setFilter(key)}
              aria-pressed={filter === key}
            >
              {label}
            </button>
          ))}
        </div>

        {data === null && loadError ? (
          <div className="support-empty">
            反馈消息加载失败
            <button type="button" className="support-link-btn" onClick={() => void load()}>
              重试
            </button>
          </div>
        ) : data === null ? (
          <div className="support-empty">正在加载反馈消息…</div>
        ) : items.length === 0 ? (
          <div className="support-empty">{filter === 'all' ? '暂时没有用户反馈' : '当前筛选下没有消息'}</div>
        ) : (
          <div className="support-list">
            {items.map((item) => (
              <article key={item.id} className={`support-item${item.read ? '' : ' unread'}`}>
                <div className="support-item-top">
                  <span className={`support-role-tag ${item.role || 'student'}`}>{item.roleLabel || (item.role === 'teacher' ? '教师' : '学生')}</span>
                  <b>{item.realName || item.account || '未知用户'}</b>
                  <small>{[item.account, item.studentNo && item.studentNo !== item.account ? item.studentNo : ''].filter(Boolean).join(' · ')}</small>
                  <time>{formatDateTime(item.createdAt)}</time>
                </div>
                <div className="support-item-cat">
                  <span className="support-cat-tag">{item.category || '其他'}</span>
                  {!item.read && <i className="support-unread-dot">未读</i>}
                  {item.reply && <span className="support-state-tag done">已回复</span>}
                </div>
                <p className="support-item-content">{item.content}</p>
                {item.reply && (
                  <div className="support-reply-bubble">
                    <b>我的回复</b>
                    <span>{item.reply}</span>
                    <time>{formatDateTime(item.repliedAt)}</time>
                  </div>
                )}
                <div className="support-item-actions">
                  {!item.read && (
                    <button
                      type="button"
                      className="support-mini-btn"
                      disabled={busyId === item.id}
                      onClick={() => void markRead(item)}
                    >
                      标为已读
                    </button>
                  )}
                  <button type="button" className="support-mini-btn pri" onClick={() => startReply(item)}>
                    {replyFor === item.id ? '收起' : item.reply ? '修改回复' : '回复'}
                  </button>
                </div>
                {replyFor === item.id && (
                  <div className="support-reply-box">
                    <textarea
                      className="support-textarea"
                      rows={3}
                      maxLength={MAX_LEN}
                      value={replyText}
                      placeholder="输入回复内容，发送后该用户会立即看到"
                      aria-label="回复内容"
                      onChange={(e) => setReplyText(e.target.value)}
                    />
                    <div className="support-form-foot">
                      <span>{replyText.length}/{MAX_LEN}</span>
                      <button
                        type="button"
                        className="support-submit"
                        disabled={busyId === item.id || replyText.trim().length < 1}
                        onClick={() => void submitReply(item)}
                      >
                        <SendOutlined aria-hidden /> {busyId === item.id ? '发送中…' : '发送回复'}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </Drawer>
    </>
  );
}
