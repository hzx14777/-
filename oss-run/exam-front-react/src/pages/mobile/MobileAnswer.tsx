/**
 * 移动端答题页（学员正式作答）
 *
 * 与 PC 版 `pages/Answer.tsx` 使用同一套接口与规则：
 * - 取卷 `GET /attempts/:id`、自动保存 `PATCH /attempts/:id/answers`、
 *   交卷 `POST /attempts/:id/submit`、行为事件 `POST /attempts/:id/events`，一个字段都不新增；
 * - 答案结构与 PC 完全一致（单选/判断=选项 id 字符串、多选=id 数组、填空=按空数组、简答=字符串），
 *   因此两端交替作答、交卷判分结果必然一致；
 * - 计时以服务端 `deadlineAt` 为唯一权威：本地每秒刷新一次剩余秒数，回到前台时自动校正，
 *   避免手机切后台被系统节流导致倒计时变慢；「时间到」后仍保留交卷入口（与 PC 同规则）。
 *
 * 版式差异只在「窄屏 + 触控」：顶栏计时与交卷、单题滚动、底部题目切换、答题卡抽屉。
 * 老师/管理员的判定与权限完全沿用服务端下发的字段，本页不做任何本地规则重算。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Button, Drawer, Input } from 'antd';
import {
  BookOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  EditOutlined,
  FlagFilled,
  FlagOutlined,
  LeftOutlined,
  RightOutlined,
  UnorderedListOutlined
} from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { optionsOf } from '../../utils/paper';
import { dict } from '../../constants/dictionary';
import PageLoading from '../../components/PageLoading';

const CN_NUM = ['一', '二', '三', '四', '五'];

/** 与 PC 同一套「已作答」判定，避免两端统计口径不一致 */
const isDone = (v: any) => v !== '' && v != null && !(Array.isArray(v) && !v.length);

export default function MobileAnswer() {
  const { attemptId } = useParams();
  const nav = useNavigate();
  const { message, modal } = AntApp.useApp();

  const [a, setA] = useState<any>(null);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [cur, setCur] = useState(0);
  const [remain, setRemain] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [flags, setFlags] = useState<Set<number>>(new Set());
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [savedAt, setSavedAt] = useState('');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [draftOpen, setDraftOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [timeUp, setTimeUp] = useState(false);

  const eventsBuf = useRef<any[]>([]);
  const answersRef = useRef(answers);
  answersRef.current = answers;
  /** 服务端下发的绝对截止时刻（毫秒），存在时优先用它算剩余时间 */
  const deadlineRef = useRef<number | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  /* ---- 加载答卷 ---- */
  useEffect(() => {
    if (!attemptId) return;
    endpoints
      .attempt(attemptId)
      .then((r: any) => {
        setA(r);
        setAnswers(r.answers || {});
        setRemain(r.remainSeconds || 0);
        deadlineRef.current = r.deadlineAt ? new Date(r.deadlineAt).getTime() : null;
      })
      .catch(() => {});
  }, [attemptId]);

  /* ---- 草稿纸：与 PC 共用同一个 localStorage 键 ---- */
  useEffect(() => {
    if (!attemptId) return;
    try {
      const raw = localStorage.getItem(`yj_draft_${attemptId}`);
      setDrafts(raw ? JSON.parse(raw) : {});
    } catch {
      setDrafts({});
    }
  }, [attemptId]);

  /* ---- 计时：以服务端 deadline 为准，回前台立即校正 ---- */
  useEffect(() => {
    if (!a || a.status !== 'answering') return;
    const tick = () => {
      const d = deadlineRef.current;
      if (d) {
        const left = Math.max(0, Math.round((d - Date.now()) / 1000));
        setRemain(left);
        if (left === 0) setTimeUp(true);
      } else {
        /* 服务端未带 deadlineAt 时退回本地递减，行为与 PC 一致 */
        setRemain((x) => Math.max(0, x - 1));
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    /* 手机切后台/锁屏后定时器会被节流，回到前台必须重新对齐服务端时间 */
    const onVis = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [a?.id, a?.status]);

  /* ---- 自动保存（20s，与 PC 相同频率） ---- */
  const save = useCallback(async () => {
    if (!attemptId || !a || a.status !== 'answering') return;
    setSaveState('saving');
    try {
      await endpoints.saveAnswers(attemptId, answersRef.current);
      setSaveState('saved');
      setSavedAt(new Date().toTimeString().slice(0, 5));
    } catch {
      /* 失败由下个周期静默重试，不打断作答 */
      setSaveState('idle');
    }
  }, [attemptId, a?.id, a?.status]);

  useEffect(() => {
    if (!a || a.status !== 'answering') return;
    const t = setInterval(save, 20000);
    return () => clearInterval(t);
  }, [a?.id, a?.status, save]);

  /* ---- 行为留痕：监听项与 PC 完全一致（仅留痕，不阻断作答） ---- */
  const track = useCallback((type: string, detail?: string) => {
    eventsBuf.current.push({ type, detail: detail || '' });
  }, []);

  useEffect(() => {
    if (!attemptId || !a || a.status !== 'answering') return;
    const flush = () => {
      if (!eventsBuf.current.length) return;
      const list = eventsBuf.current.splice(0);
      endpoints.pushEvents(attemptId, list).catch(() => {});
    };
    const onVis = () => {
      if (document.hidden) {
        track('blur', '切出页面');
        /* 手机端离开页面风险更高：先落一次答案，再埋点，切回时读服务端最新进度 */
        save();
        flush();
      }
    };
    const onFs = () => {
      if (!document.fullscreenElement) track('fullscreen_exit', '退出全屏');
    };
    const onCopy = () => track('copy', '复制操作');
    const onPaste = () => track('paste', '粘贴操作');
    const onCtx = (e: Event) => {
      e.preventDefault();
      track('contextmenu', '右键菜单');
    };
    document.addEventListener('visibilitychange', onVis);
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('copy', onCopy);
    document.addEventListener('paste', onPaste);
    document.addEventListener('contextmenu', onCtx);
    const t = setInterval(flush, 8000);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('paste', onPaste);
      document.removeEventListener('contextmenu', onCtx);
      clearInterval(t);
      flush();
    };
  }, [attemptId, a?.id, a?.status, track, save]);

  const setAnswer = (qid: string, val: any) => setAnswers((prev) => ({ ...prev, [qid]: val }));

  const writeDraft = (qid: string, v: string) => {
    const next = { ...drafts };
    if (v.trim()) next[qid] = v;
    else delete next[qid];
    setDrafts(next);
    try {
      localStorage.setItem(`yj_draft_${attemptId}`, JSON.stringify(next));
    } catch {
      /* 隐私模式或配额满时忽略，不阻断作答 */
    }
  };

  const answeredCount = useMemo(
    () => (a ? a.questions.filter((x: any) => isDone(answers[x.qid])).length : 0),
    [a, answers]
  );

  const doSubmit = useCallback(() => {
    const total = a?.questions?.length || 0;
    const blank = total - answeredCount;
    modal.confirm({
      title: '确认交卷？',
      content: `已答 ${answeredCount} / ${total} 题${blank > 0 ? `，还有 ${blank} 题未作答` : ''}。交卷后客观题立即判分，简答题进入阅卷队列，且不可再修改。`,
      okText: '确认交卷',
      cancelText: '继续作答',
      /* 手机端：确认框居中、按钮放大到易点尺寸（走 antd 属性，不覆盖 .ant-* 内部样式） */
      centered: true,
      okButtonProps: { size: 'large' },
      cancelButtonProps: { size: 'large' },
      onOk: async () => {
        setSubmitting(true);
        try {
          await save();
          const r = await endpoints.submitAttempt(attemptId!, answersRef.current);
          message.success(r.message || '已交卷');
          nav(`/result/${r.attemptId}`);
        } finally {
          setSubmitting(false);
        }
      }
    });
  }, [a?.questions?.length, answeredCount, attemptId, message, modal, nav, save]);

  const mm = useMemo(() => {
    const h = Math.floor(remain / 3600);
    const m = Math.floor((remain % 3600) / 60);
    const s = remain % 60;
    const two = (n: number) => String(n).padStart(2, '0');
    return h > 0 ? `${two(h)}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
  }, [remain]);

  /* 题型分组：与 PC 左侧导航同一套顺序，用于答题卡分区 */
  const navGroups = useMemo(() => {
    if (!a) return [];
    const map = new Map<string, { i: number; q: any }[]>();
    a.questions.forEach((q: any, i: number) => {
      const arr = map.get(q.type) || [];
      arr.push({ i, q });
      map.set(q.type, arr);
    });
    return ['single', 'multiple', 'judge', 'blank', 'essay']
      .filter((t) => map.has(t))
      .map((t) => ({
        type: t,
        label: dict('questionType', t).label,
        items: map.get(t)!
      }));
  }, [a]);

  /* 切题后回到题首，避免带着上一题的滚动位置看新题 */
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [cur]);

  if (!a) return <PageLoading tip="正在加载答卷…" minHeight={320} />;

  if (a.status !== 'answering') {
    return (
      <div className="m-exam-done">
        <CheckCircleFilled style={{ fontSize: 42, color: 'var(--yj-ok)' }} />
        <h2>该答卷已提交</h2>
        <p>客观题已判分，简答题确认后可查看完整成绩。</p>
        <Button type="primary" size="large" block onClick={() => nav(`/result/${a.id}`)}>
          查看成绩单
        </Button>
      </div>
    );
  }

  const total = a.questions.length;
  const q = a.questions[cur];
  const ans = answers[q.qid];
  const flagged = flags.has(cur);
  const groupName = a.groups.find((g: any) => g.id === q.group)?.name;
  const progress = total ? Math.round((answeredCount / total) * 100) : 0;
  const urgent = remain <= 300;
  const canBack = a.allowBacktrack && cur > 0;

  const toggleFlag = () =>
    setFlags((prev) => {
      const next = new Set(prev);
      if (next.has(cur)) next.delete(cur);
      else next.add(cur);
      return next;
    });

  const go = (i: number) => {
    if (i < 0 || i >= total) return;
    if (i < cur && !a.allowBacktrack) return;
    setCur(i);
  };

  const renderAnswer = () => {
    if (q.type === 'single' || q.type === 'judge') {
      const opts = optionsOf(q);
      return (
        <div className="m-opts" role="radiogroup" aria-label="选项">
          {opts.map((o: any) => {
            const on = ans === o.id;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={on}
                className={`m-opt${on ? ' on' : ''}`}
                onClick={() => setAnswer(q.qid, o.id)}
              >
                {q.type !== 'judge' && <span className="m-opt-k">{o.id}</span>}
                <span className="m-opt-t">{o.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (q.type === 'multiple') {
      const arr: string[] = Array.isArray(ans) ? ans : [];
      return (
        <div className="m-opts" role="group" aria-label="多选项">
          {optionsOf(q).map((o: any) => {
            const on = arr.includes(o.id);
            return (
              <button
                key={o.id}
                type="button"
                aria-pressed={on}
                className={`m-opt m-opt-multi${on ? ' on' : ''}`}
                onClick={() => setAnswer(q.qid, on ? arr.filter((x) => x !== o.id) : [...arr, o.id])}
              >
                <span className="m-opt-k">{o.id}</span>
                <span className="m-opt-t">{o.content}</span>
              </button>
            );
          })}
        </div>
      );
    }

    if (q.type === 'blank') {
      const n = q.blankCount || 1;
      return (
        <div className="m-blanks">
          {Array.from({ length: n }).map((_, i) => (
            <label key={i} className="m-blank">
              <span>第 {i + 1} 空</span>
              <Input
                size="large"
                placeholder="填写答案"
                style={{ fontSize: 16 }}
                autoComplete="off"
                value={(Array.isArray(ans) ? ans[i] : ans) || ''}
                onChange={(e) => {
                  const next = Array.isArray(ans) ? [...ans] : new Array(n).fill('');
                  next[i] = e.target.value;
                  setAnswer(q.qid, next);
                }}
              />
            </label>
          ))}
        </div>
      );
    }

    return (
      <div>
        <Input.TextArea
          rows={6}
          style={{ fontSize: 16, lineHeight: 1.7 }}
          value={ans || ''}
          onChange={(e) => setAnswer(q.qid, e.target.value)}
          placeholder="按采分点分条作答：先给结论，再写依据。系统将先由 AI 初评，再由教师确认。"
        />
        <div className="m-essay-count">{(ans || '').length} 字</div>
      </div>
    );
  };

  return (
    <div className="m-exam">
      {/* ---------------- 考试顶栏：标题 / 计时 / 交卷 ---------------- */}
      <header className="m-exam-bar">
        <div className="m-exam-bar-row">
          <div className="m-exam-name">
            <b>{a.examTitle}</b>
            <span>
              {a.userName || '考生'} · {total} 题 · {a.allowBacktrack ? '可回查' : '禁止回查'}
            </span>
          </div>
          <div className={`m-exam-timer${urgent ? ' urgent' : ''}`} aria-live="off">
            <ClockCircleOutlined />
            <span className="num">{mm}</span>
          </div>
          <button type="button" className="m-exam-submit" disabled={submitting} onClick={doSubmit}>
            交卷
          </button>
        </div>
        <div className="m-exam-bar-row2">
          <span className="m-exam-count">
            已答 <b>{answeredCount}</b>/{total}
          </span>
          <div className="m-exam-prog">
            <i style={{ width: `${progress}%` }} />
          </div>
          <span className="m-exam-pct">{progress}%</span>
        </div>
        {(timeUp || remain === 0) && (
          <div className="m-exam-alert">考试时间已到，请立即交卷（已作答内容不会丢失）。</div>
        )}
      </header>

      {/* ---------------- 单题 ---------------- */}
      <main className="m-exam-body" ref={bodyRef}>
        <div className="m-qcard">
          <div className="m-qhead">
            <span className="m-qno num">{String(cur + 1).padStart(2, '0')}</span>
            <span className="m-qof">/ {total}</span>
            <span className="m-badge pri">{dict('questionType', q.type).label}</span>
            <span className="m-badge gold">{q.score} 分</span>
            <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
              <button
                type="button"
                className={`m-q-tool${drafts[q.qid] ? ' on' : ''}`}
                aria-label="草稿纸"
                onClick={() => setDraftOpen(true)}
              >
                <EditOutlined />
                草稿
              </button>
              <button
                type="button"
                className={`m-q-tool${flagged ? ' warn' : ''}`}
                aria-label={flagged ? '取消标记' : '标记待查'}
                onClick={toggleFlag}
              >
                {flagged ? <FlagFilled /> : <FlagOutlined />}
                {flagged ? '已标记' : '标记'}
              </button>
            </span>
          </div>

          {groupName && <div className="m-qgroup">{groupName}</div>}
          <div className="m-qstem">{q.stem}</div>
          {renderAnswer()}
        </div>

        <div className="m-qfoot-tip">
          {a.allowBacktrack ? '本场允许回查修改，答案每 20 秒自动保存。' : '本场禁止回查，提交前请确认当前题。'}
          {saveState === 'saved' && ` 已保存 ${savedAt}`}
          {saveState === 'saving' && ' 正在保存…'}
        </div>

        {a.events?.length > 0 && (
          <div className="m-proctor">
            行为留痕：{a.events.slice(-3).map((e: any) => `${e.type}${e.detail ? `(${e.detail})` : ''}`).join('；')}
          </div>
        )}
      </main>

      {/* ---------------- 底部：切题与答题卡 ---------------- */}
      <footer className="m-exam-foot">
        <button type="button" className="m-exam-nav" disabled={!canBack} onClick={() => go(cur - 1)}>
          <LeftOutlined />
          上一题
        </button>
        <button type="button" className="m-exam-sheet-btn" onClick={() => setSheetOpen(true)}>
          <UnorderedListOutlined />
          答题卡
          <b>
            {answeredCount}/{total}
          </b>
        </button>
        <button
          type="button"
          className="m-exam-nav primary"
          disabled={submitting}
          onClick={() => (cur >= total - 1 ? doSubmit() : go(cur + 1))}
        >
          {cur >= total - 1 ? '提交' : '下一题'}
          {cur < total - 1 && <RightOutlined />}
        </button>
      </footer>

      {/* ---------------- 答题卡抽屉 ---------------- */}
      <Drawer
        title={`答题卡 ${answeredCount}/${total}`}
        placement="bottom"
        height="76%"
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        styles={{ body: { display: 'flex', flexDirection: 'column', paddingBottom: 12 } }}
      >
        <div className="m-sheet-sum">
          <div>
            <b>{answeredCount}</b>
            <span>已答</span>
          </div>
          <div>
            <b>{total - answeredCount}</b>
            <span>未答</span>
          </div>
          <div>
            <b>{flags.size}</b>
            <span>标记</span>
          </div>
          <div>
            <b>{progress}%</b>
            <span>完成度</span>
          </div>
        </div>

        <div className="m-sheet-scroll">
          {navGroups.map((g, gi) => (
            <div key={g.type} className="m-sheet-group">
              <div className="m-sheet-group-title">
                {CN_NUM[gi]}、{g.label}
              </div>
              <div className="m-sheet-grid">
                {g.items.map(({ i, q: item }) => {
                  const done = isDone(answers[item.qid]);
                  return (
                    <button
                      key={item.qid}
                      type="button"
                      className={`m-sheet-cell${done ? ' done' : ''}${i === cur ? ' on' : ''}`}
                      onClick={() => {
                        setCur(i);
                        setSheetOpen(false);
                      }}
                    >
                      {i + 1}
                      {flags.has(i) && <i className="flag" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}

          <div className="m-sheet-legend">
            <span>
              <i style={{ background: '#1657D6' }} />
              当前
            </span>
            <span>
              <i style={{ background: '#C9DBFA' }} />
              已答
            </span>
            <span>
              <i style={{ background: '#E7ECF5' }} />
              未答
            </span>
            <span>
              <i style={{ background: '#C89B3C' }} />
              标记
            </span>
          </div>
          <div className="m-sheet-save">
            <BookOutlined /> 答案每 20 秒自动保存，交卷后不可再修改。
          </div>
        </div>

        <Button danger type="primary" size="large" block loading={submitting} onClick={() => { setSheetOpen(false); doSubmit(); }}>
          交卷并结束作答
        </Button>
      </Drawer>

      {/* ---------------- 草稿纸（仅本机，不参与阅卷） ---------------- */}
      <Drawer
        title={`草稿纸 · 第 ${cur + 1} 题`}
        placement="bottom"
        height="82%"
        open={draftOpen}
        onClose={() => setDraftOpen(false)}
        styles={{ body: { display: 'flex', flexDirection: 'column' } }}
      >
        <div className="m-hint" style={{ marginBottom: 8 }}>
          {q.stem}
        </div>
        <Input.TextArea
          style={{ flex: 1, minHeight: 140, fontSize: 16, lineHeight: 1.7 }}
          value={drafts[q.qid] || ''}
          onChange={(e) => writeDraft(q.qid, e.target.value)}
          placeholder="写思路、列公式、拆采分点…"
        />
        <div className="m-hint" style={{ marginTop: 8 }}>
          草稿仅保存在本机浏览器，不参与阅卷、不随答卷上传；换设备或清理缓存后会丢失。本场已有 {Object.keys(drafts).length} 题记录了草稿。
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <Button block size="large" onClick={() => writeDraft(q.qid, '')} disabled={!drafts[q.qid]}>
            清空本题
          </Button>
          <Button block size="large" type="primary" onClick={() => setDraftOpen(false)}>
            完成
          </Button>
        </div>
      </Drawer>
    </div>
  );
}
