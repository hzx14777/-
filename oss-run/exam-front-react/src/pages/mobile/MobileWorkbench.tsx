/**
 * 管理员端：发布题库（保持原序不打乱）& 生成试卷（生成排布 → 调整题序 → 移交试卷库）& 试卷库（预览 / 发布试卷）
 * 题目先在平台外编制完成并在「方案题库」上传压缩包/文档；本页负责发布题库、生成标准周考试卷、管理试卷库并发布考试。
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { App as AntApp, Drawer, Input, Slider } from 'antd';
import {
  CheckCircleFilled,
  CheckOutlined,
  HolderOutlined,
  ReloadOutlined,
  RightOutlined,
  SwapOutlined,
  UnorderedListOutlined
} from '@ant-design/icons';
import { useLocation } from 'react-router-dom';
import { endpoints } from '../../api';
import { formatDateTime, formatDateTimeRange } from '../../utils/format';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';
import { useLongPressReorder } from '../../utils/useLongPressReorder';
import {
  allocatePaperScoreTable,
  isPaperScorePlanError,
  PAPER_SCORE_MAX_TOTAL,
  PAPER_SCORE_WEIGHTS,
  resolveFeasiblePaperTotal,
  type PaperScoreType
} from '../../utils/paperScorePlan';

/** 难度标签仅用于展示 AI 评估结果，不参与抽题与计分 */
const DIFFICULTY_LABEL: Record<string, string> = { easy: '简单', medium: '中档', hard: '困难' };

type DraftQuestion = {
  id: string;
  type: string;
  stem: string;
  options?: { id: string; content: string }[];
  answer?: any;
  analysis?: string;
  score?: number;
  /** 服务端按复杂度划分的难度档：easy / medium / hard */
  difficulty?: string;
  wrongCount?: number;
};

type PaperDraft = {
  bankId: string;
  bankTitle: string;
  title: string;
  items: DraftQuestion[];
  /** 生成时的默认题序，用于「恢复默认」与判断是否已调整 */
  initialIds: string[];
  composition: any;
};

const QUESTION_TYPE_META: Record<string, { label: string; tone: string }> = {
  single: { label: '单选', tone: 'gray' },
  multiple: { label: '多选', tone: 'gray' },
  judge: { label: '判断', tone: 'gray' },
  essay: { label: '论述', tone: 'gray' }
};

/** 整卷题型顺序固定：单选 → 多选 → 判断 → 论述（任何调序 / 乱序都只发生在同题型内部） */
const TYPE_ORDER = ['single', 'multiple', 'judge', 'essay'] as const;
type PaperQType = (typeof TYPE_ORDER)[number];

/** 标准周考各题型（同题型每题分值一致，由总分自动规划） */
const PAPER_TYPE_DEFS: { type: PaperQType; label: string }[] = [
  { type: 'single', label: '单选' },
  { type: 'multiple', label: '多选' },
  { type: 'judge', label: '判断' },
  { type: 'essay', label: '论述' }
];
const DEFAULT_PAPER_COUNTS: Record<PaperQType, number> = { single: 5, multiple: 5, judge: 10, essay: 2 };
const MAX_COUNT_PER_TYPE = 50;
const MAX_TOTAL_QUESTIONS = 100;
const PAPER_COUNTS_KEY = 'yj_workbench_paper_counts_v1';
const PAPER_TOTAL_KEY = 'yj_workbench_paper_total_v1';
/** 按题库选题：每次拉取 50 题（与服务端题库预览分页上限一致），逐页加载直至题库全部题目 */
const PICKER_PAGE_SIZE = 50;
const PICKER_MAX_PAGES = 200;

/** 时间戳 / ISO → `<input type="datetime-local">` 需要的本地时间值 `YYYY-MM-DDTHH:mm` */
function toDateTimeLocal(v?: string | number | Date | null): string {
  if (v === undefined || v === null || v === '') return '';
  const d = new Date(v);
  if (!Number.isFinite(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 新建考试默认时间窗：当前整分钟开始，48 小时后截止（与后端默认一致） */
function defaultExamSchedule(): { start: string; end: string } {
  const start = new Date();
  start.setSeconds(0, 0);
  const end = new Date(start.getTime() + 48 * 3600 * 1000);
  return { start: toDateTimeLocal(start), end: toDateTimeLocal(end) };
}

function readSavedPaperCounts(): Record<PaperQType, number> {
  try {
    const raw = localStorage.getItem(PAPER_COUNTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const next = { ...DEFAULT_PAPER_COUNTS };
      let valid = true;
      for (const t of TYPE_ORDER) {
        const v = Number(parsed?.[t]);
        if (!Number.isInteger(v) || v < 0 || v > MAX_COUNT_PER_TYPE) {
          valid = false;
          break;
        }
        next[t] = v;
      }
      const total = TYPE_ORDER.reduce((sum, t) => sum + next[t], 0);
      if (valid && total > 0 && total <= MAX_TOTAL_QUESTIONS) return next;
    }
  } catch {
    /* 本地存储不可用时回退默认题量 */
  }
  return { ...DEFAULT_PAPER_COUNTS };
}

function persistPaperCounts(counts: Record<PaperQType, number>) {
  try {
    localStorage.setItem(PAPER_COUNTS_KEY, JSON.stringify(counts));
  } catch {
    /* 忽略持久化失败 */
  }
}

const AI_DIFFICULTY_KEY = 'yj_workbench_ai_difficulty_v1';
/** 读取某题库上次 AI 评估的评分表（qid -> 1..5 分），与题库 id 绑定，题目变更后服务端会按内容哈希重评 */
function readCachedAiScores(bankId: string): Record<string, number> {
  try {
    const raw = localStorage.getItem(AI_DIFFICULTY_KEY);
    if (raw) {
      const doc = JSON.parse(raw);
      if (doc && doc.bankId === bankId && doc.scores && typeof doc.scores === 'object') return doc.scores;
    }
  } catch {
    /* 本地存储不可用时忽略 */
  }
  return {};
}

function persistAiScores(bankId: string, scores: Record<string, number>) {
  try {
    localStorage.setItem(AI_DIFFICULTY_KEY, JSON.stringify({ bankId, scores, at: Date.now() }));
  } catch {
    /* 忽略持久化失败 */
  }
}

/** 基准总分：各题型题量 × 基准单题分（4/6/2/15） */
function baseTotalOf(counts: Record<PaperQType, number>): number {
  return TYPE_ORDER.reduce((sum, t) => sum + (Number(counts[t]) || 0) * PAPER_SCORE_WEIGHTS[t], 0);
}

/** 读取上次设定的总分；若与当前题量不兼容则回退基准总分 */
function readSavedPaperTotal(counts: Record<PaperQType, number>): number {
  const base = baseTotalOf(counts);
  try {
    const raw = localStorage.getItem(PAPER_TOTAL_KEY);
    if (raw) {
      const v = Number(raw);
      if (Number.isInteger(v) && v >= 1 && v <= PAPER_SCORE_MAX_TOTAL) {
        const plan = allocatePaperScoreTable(counts, v);
        if (!isPaperScorePlanError(plan)) return v;
      }
    }
  } catch {
    /* 本地存储不可用时回退基准总分 */
  }
  return base > 0 ? base : 1;
}

function persistPaperTotal(total: number) {
  try {
    localStorage.setItem(PAPER_TOTAL_KEY, String(total));
  } catch {
    /* 忽略持久化失败 */
  }
}

/** 按当前题库各题型实际题量收敛题量配置，避免请求超过题库上限 */
function fitCountsToBank(
  counts: Record<PaperQType, number>,
  available?: Record<string, number> | null
): Record<PaperQType, number> {
  if (!available) return { ...counts };
  const next = { ...counts };
  for (const t of TYPE_ORDER) {
    const max = Math.max(0, Math.min(MAX_COUNT_PER_TYPE, Number(available[t] ?? 0)));
    next[t] = Math.max(0, Math.min(Number(next[t]) || 0, max));
  }
  if (TYPE_ORDER.reduce((sum, t) => sum + next[t], 0) <= 0) {
    for (const t of TYPE_ORDER) {
      const max = Math.max(0, Math.min(MAX_COUNT_PER_TYPE, Number(available[t] ?? 0)));
      next[t] = Math.min(DEFAULT_PAPER_COUNTS[t], max);
    }
  }
  return next;
}

/** 取某题型在当前草稿中的连续下标区间（拖拽 / 键盘调序只允许在此区间内） */
function typeRangeOf(items: DraftQuestion[], type: string): { min: number; max: number } | null {
  let min = -1;
  let max = -1;
  items.forEach((q, idx) => {
    if (q.type === type) {
      if (min < 0) min = idx;
      max = idx;
    }
  });
  return min < 0 ? null : { min, max };
}

function formatAnswer(a: any): string {
  if (Array.isArray(a)) return a.join('、');
  if (a === 'T') return '正确';
  if (a === 'F') return '错误';
  return String(a ?? '');
}

export default function MobileWorkbench() {
  const loc = useLocation();
  const { message, modal } = AntApp.useApp();

  const initModeRaw = new URLSearchParams(loc.search).get('mode');
  const initMode: 'generate' | 'compose' | 'library' =
    initModeRaw === 'compose' || initModeRaw === 'library' ? initModeRaw : 'generate';
  const initBankId = new URLSearchParams(loc.search).get('bankId') || '';
  const initPlanId = new URLSearchParams(loc.search).get('planId') || '';

  const [mode, setMode] = useState<'generate' | 'compose' | 'library'>(initMode);
  const [hub, setHub] = useState<any>(null);

  /* 按学习方案勾选具体周次生成题库 */
  const [planId, setPlanId] = useState<string>(initPlanId);
  const [selectedWeeks, setSelectedWeeks] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [genResult, setGenResult] = useState<any>(null);

  /* 标准周考组卷 */
  const [bankId, setBankId] = useState<string>(initBankId);
  const [examTitle, setExamTitle] = useState<string>('');
  const [wrongBoost, setWrongBoost] = useState<number>(40);
  const [composing, setComposing] = useState(false);
  /* 各题型题量（可自由 −/+ 调节，记住上次设置；整卷顺序始终为 单选→多选→判断→论述） */
  const [paperCounts, setPaperCounts] = useState<Record<PaperQType, number>>(readSavedPaperCounts);
  /* 整卷总分（可手动输入，确定后同题型所有题目统一每题分值，由总分自动规划，并记住上次设置） */
  const [paperTotalScore, setPaperTotalScore] = useState<number>(() => readSavedPaperTotal(paperCounts));
  const [totalInput, setTotalInput] = useState<string>(() => String(paperTotalScore));
  /* 题量 / 总分设置面板默认收起，正常按原组卷配置直接组卷；需要调整时点按钮展开 */
  const [setupOpen, setSetupOpen] = useState(false);

  /* 按题库题目出题：弹出题库抽屉逐题浏览全部题目，点击题目看详情，右侧圆框勾选后直接组卷 */
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuestions, setPickerQuestions] = useState<any[]>([]);
  const [pickerTotal, setPickerTotal] = useState(0);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerLoadingMore, setPickerLoadingMore] = useState(false);
  const [pickerError, setPickerError] = useState(false);
  const [pickerExpandedId, setPickerExpandedId] = useState('');
  const [pickedIds, setPickedIds] = useState<string[]>([]);
  /* 按题型筛选：默认全部题型，点击「单选 / 多选 / 判断 / 论述」只显示对应题型方便勾选组卷 */
  const [pickerType, setPickerType] = useState<'all' | PaperQType>('all');
  const pickerListRef = useRef<HTMLDivElement>(null);
  const pickerReqRef = useRef(0);

  /* AI 难度评估：选中题库后自动触发，服务端用自带 Key 调 DeepSeek；评分用于展示题目难度标签，不参与计分 */
  const [aiScores, setAiScores] = useState<Record<string, number>>({});
  const [aiEvalBankId, setAiEvalBankId] = useState<string>('');
  const [aiEvalStatus, setAiEvalStatus] = useState<'idle' | 'loading' | 'done' | 'failed'>('idle');
  const [aiEvalNote, setAiEvalNote] = useState('');

  /* 试卷草稿（生成中）→ 排布调整 → 移交试卷库 */
  const [draft, setDraft] = useState<PaperDraft | null>(null);
  const [arrangeOpen, setArrangeOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string>('');
  const [publishing, setPublishing] = useState(false);
  /* 拖拽 / 键盘调序后的读屏播报文案 */
  const [liveMsg, setLiveMsg] = useState('');

  /* 试卷库：已生成并移交入库的试卷（待发布 / 已发布），可预览与发布；已归档单独查看与撤回 */
  const [library, setLibrary] = useState<any[]>([]);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState(false);
  const [libStatus, setLibStatus] = useState<'active' | 'archived'>('active');
  const [libCounts, setLibCounts] = useState({ draftCount: 0, publishedCount: 0, archivedCount: 0 });
  const [libraryOpId, setLibraryOpId] = useState('');
  const [publishingId, setPublishingId] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewPaper, setPreviewPaper] = useState<any>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewExpandedId, setPreviewExpandedId] = useState('');

  /* 发布 / 调整考试时间抽屉：设置考试开始时间 startAt 与截止时间 endAt，发布/保存后同步学生端 */
  const [schedOpen, setSchedOpen] = useState(false);
  const [schedTarget, setSchedTarget] = useState<any>(null);
  const [schedMode, setSchedMode] = useState<'publish' | 'adjust'>('publish');
  const [schedStart, setSchedStart] = useState('');
  const [schedEnd, setSchedEnd] = useState('');
  const [schedError, setSchedError] = useState('');
  const [schedSaving, setSchedSaving] = useState(false);

  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  /**
   * 把 from 位置的题目移动到 to 位置：仅允许在同一题型分组内移动（整卷顺序固定 单选→多选→判断→论述），
   * 越界时自动贴到本组边界；只调整 items 顺序，题型/题干/分值/答案随题目整体移动，不做任何改写。
   */
  const moveQuestion = (from: number, to: number) => {
    if (!draft) return;
    const total = draft.items.length;
    if (from < 0 || from >= total) return;
    const range = typeRangeOf(draft.items, draft.items[from].type);
    const target = range ? Math.max(range.min, Math.min(range.max, to)) : to;
    if (target === from || target < 0 || target >= total) return;
    setDraft((prev) => {
      if (!prev || prev.items.length !== total) return prev;
      const next = prev.items.slice();
      const [picked] = next.splice(from, 1);
      next.splice(target, 0, picked);
      return { ...prev, items: next };
    });
    const typeLabel = QUESTION_TYPE_META[draft.items[from].type]?.label || '题目';
    const tip = `第 ${from + 1} 题已在${typeLabel}题内移动到第 ${target + 1} 位`;
    setLiveMsg(tip);
    message.success(tip);
  };

  /* 长按题目进入选中 / 拖拽态，拖动让位，松手确认；只允许在同题型分组内落位，提交后直接写回 draft */
  const sort = useLongPressReorder({
    ids: draft ? draft.items.map((q) => q.id) : [],
    enabled: arrangeOpen && !!draft && !publishing,
    onBeforeActivate: () => {
      /* 同步收起展开项，保证长按激活后量到的卡片高度与位置准确 */
      flushSync(() => setExpandedId(''));
    },
    clampRange: (id) => {
      if (!draft) return null;
      const item = draft.items.find((q) => q.id === id);
      return item ? typeRangeOf(draft.items, item.type) : null;
    },
    onCommit: (from, to) => moveQuestion(from, to)
  });

  const loadLibrary = (status: 'active' | 'archived' = libStatus) => {
    setLibraryLoading(true);
    setLibraryError(false);
    endpoints
      .v2PaperLibrary(status)
      .then((r: any) => {
        setLibrary(Array.isArray(r?.items) ? r.items : []);
        setLibCounts({
          draftCount: Number(r?.draftCount) || 0,
          publishedCount: Number(r?.publishedCount) || 0,
          archivedCount: Number(r?.archivedCount) || 0
        });
      })
      .catch(() => setLibraryError(true))
      .finally(() => setLibraryLoading(false));
  };

  const switchLibStatus = (status: 'active' | 'archived') => {
    if (status === libStatus) return;
    setLibStatus(status);
    loadLibrary(status);
  };

  const load = () => {
    setLoadError(false);
    loadLibrary();
    endpoints
      .v2AdminPublishHub({ typeCounts: true })
      .then((r: any) => {
        setHub(r);
        const pickedPlan = (r?.plans || []).find((x: any) => x.id === (planId || initPlanId)) || r?.plans?.[0];
        if (pickedPlan) {
          setPlanId(pickedPlan.id);
          if (!selectedWeeks.length && pickedPlan.weeks?.[0]) {
            setSelectedWeeks([pickedPlan.weeks[0].weekKey]);
          }
        }
        const pickedBank = (r?.banks || []).find((x: any) => x.id === (bankId || initBankId)) || r?.banks?.[0];
        if (pickedBank) {
          setBankId(pickedBank.id);
          setExamTitle((prev) => prev || `${pickedBank.title} · 周五 20 分钟周考`);
          if (pickedBank.typeCounts) {
            setPaperCounts((prev) => fitCountsToBank(prev, pickedBank.typeCounts));
          }
        }
      })
      .catch(() => setLoadError(true));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  /* 服务端实时同步：发布试卷 / 题库变化 / 试卷库变化 → 发布组卷中心自动刷新（已生成草稿不受影响） */
  useSyncRefresh(['exam.published', 'exam.status', 'bank.published'], () => setReloadKey((k) => k + 1));

  /* 总分输入框与当前生效总分保持同步（题量/总分被外部调整时刷新输入框文案） */
  useEffect(() => {
    setTotalInput(String(paperTotalScore));
  }, [paperTotalScore]);

  /* 题量变化后若当前总分不可行（低于下限/超过上限），自动收敛到最近可行总分 */
  useEffect(() => {
    const check = allocatePaperScoreTable(paperCounts, paperTotalScore);
    if (!isPaperScorePlanError(check)) return;
    const fit = resolveFeasiblePaperTotal(paperCounts, paperTotalScore);
    const nextTotal = fit ? fit.totalScore : Math.max(1, baseTotalOf(paperCounts));
    setPaperTotalScore(nextTotal);
    persistPaperTotal(nextTotal);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paperCounts, bankId, hub]);

  /* 选中题库后自动触发 AI 难度评估：优先用本地缓存评分表，否则请求服务端用自带 Key 调 DeepSeek */
  const aiEvalBankRef = useRef('');
  const runAiEval = (targetBankId: string, force: boolean) => {
    setAiEvalBankId(targetBankId);
    setAiEvalStatus('loading');
    setAiEvalNote(force ? '正在重新评估题库难度…' : '服务端正在用 AI 评估题库难度…');
    endpoints
      .v2AdminAiDifficulty({ bankId: targetBankId, force })
      .then((r: any) => {
        const scores: Record<string, number> = {};
        const items = Array.isArray(r?.items) ? r.items : [];
        items.forEach((it: any) => {
          const v = Number(it?.difficulty);
          if (Number.isFinite(v)) scores[String(it.id)] = v;
        });
        const fromScores = r?.scores && typeof r.scores === 'object' ? r.scores : null;
        const finalScores = Object.keys(scores).length ? scores : (fromScores || {});
        setAiScores(finalScores);
        setAiEvalStatus('done');
        persistAiScores(targetBankId, finalScores);
        const cached = Number(r?.cache?.hit || 0);
        const aiScored = Number(r?.cache?.aiScored || 0);
        const model = r?.model || '';
        setAiEvalNote(
          r?.fallbackReason === 'offline_demo'
            ? `本地估算 ${aiScored} 题（离线模式，不联网）`
            : r?.aiAvailable === false
              ? `${r?.fallbackReason === 'no_api_key' ? '服务端未配置 Key' : 'AI 暂不可用'}，使用历史评分兜底`
              : `AI 已评估 ${aiScored} 题${cached ? ` · 复用缓存 ${cached} 题` : ''}${model ? ` · ${model}` : ''}`
        );
      })
      .catch(() => {
        setAiEvalStatus('failed');
        setAiEvalNote('AI 评估失败，可按题目复杂度兜底标识难度');
      });
  };

  useEffect(() => {
    if (!hub || !bankId) return;
    if (aiEvalBankRef.current === bankId) return;
    aiEvalBankRef.current = bankId;
    const cached = readCachedAiScores(bankId);
    if (Object.keys(cached).length) {
      setAiScores(cached);
      setAiEvalBankId(bankId);
      setAiEvalStatus('done');
      setAiEvalNote('已加载本地缓存的 AI 难度评分');
      return;
    }
    runAiEval(bankId, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bankId, hub, reloadKey]);

  /* 选题抽屉各题型题量统计（按题库全部题目统计，不随当前筛选变化） */
  const pickerTypeCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    pickerQuestions.forEach((q) => {
      const t = String(q?.type || '');
      counts[t] = (counts[t] || 0) + 1;
    });
    return counts;
  }, [pickerQuestions]);

  /* 当前筛选题型下展示的题目（no 为题库原始题号，筛选后仍对应题库第 N 题） */
  const pickerFiltered = useMemo(() => {
    const list: { q: any; no: number }[] = [];
    pickerQuestions.forEach((q, idx) => {
      if (pickerType === 'all' || String(q?.type) === pickerType) list.push({ q, no: idx + 1 });
    });
    return list;
  }, [pickerQuestions, pickerType]);

  if (!hub) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="命题工作台加载失败"
            description="学习方案与题库未能加载，请检查网络后重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载学习方案与题库…" minHeight={280} />;
  }

  const plans: any[] = hub.plans || [];
  const banks: any[] = hub.banks || [];
  const currentPlan = plans.find((p) => p.id === planId) || plans[0];
  const planWeeks: any[] = currentPlan?.weeks || [];
  const currentBank = banks.find((b) => b.id === bankId) || banks[0];
  const totalPaperQuestions = TYPE_ORDER.reduce((sum, t) => sum + (Number(paperCounts[t]) || 0), 0);
  /* 按当前题量与目标总分规划各题型统一单题分值（同题型所有题目分值一致） */
  const paperScorePlan = allocatePaperScoreTable(paperCounts, paperTotalScore);
  const scoreTable = isPaperScorePlanError(paperScorePlan) ? {} : paperScorePlan.scoreTable;
  const totalPaperScore = isPaperScorePlanError(paperScorePlan) ? paperTotalScore : paperScorePlan.totalScore;

  const maxCountOfType = (type: PaperQType) => {
    const fromBank = currentBank?.typeCounts ? Number(currentBank.typeCounts[type]) : NaN;
    const cap = Number.isFinite(fromBank) ? Math.min(MAX_COUNT_PER_TYPE, Math.max(0, fromBank)) : MAX_COUNT_PER_TYPE;
    return cap;
  };

  /* 写入新题量（并保证总分在新题量下可行；如需修正总分同步写回输入框与本地记忆） */
  const commitPaperCounts = (next: Record<PaperQType, number>): number => {
    const fit = resolveFeasiblePaperTotal(next, paperTotalScore);
    const nextTotal = fit ? fit.totalScore : Math.max(1, baseTotalOf(next));
    setPaperCounts(next);
    persistPaperCounts(next);
    if (nextTotal !== paperTotalScore) {
      setPaperTotalScore(nextTotal);
      persistPaperTotal(nextTotal);
    }
    return nextTotal;
  };

  /* 确认输入的总分：校验后写入并按新总分重新规划各题型单题分值；旧草稿失效需重新生成 */
  const commitTotalInput = () => {
    if (composing) {
      setTotalInput(String(paperTotalScore));
      return;
    }
    const text = String(totalInput || '').trim();
    if (!text || !/^\d+$/.test(text)) {
      message.warning('请输入整数总分');
      setTotalInput(String(paperTotalScore));
      return;
    }
    const v = Number(text);
    if (v === paperTotalScore) {
      setTotalInput(String(v));
      return;
    }
    const plan = allocatePaperScoreTable(paperCounts, v);
    if (isPaperScorePlanError(plan)) {
      message.warning(plan.error);
      setTotalInput(String(paperTotalScore));
      return;
    }
    setPaperTotalScore(v);
    persistPaperTotal(v);
    setTotalInput(String(v));
    if (draft) {
      sort.cancelDrag();
      setDraft(null);
      setExpandedId('');
      message.info(`总分已设为 ${v} 分，各题型单题分值已重新规划，请重新生成试卷`);
    } else {
      message.success(`总分已设为 ${v} 分，各题型单题分值已按总分规划`);
    }
  };

  /* 调节某题型题量：同题型内 −/+，受题库可选题量、单题型上限与整卷总题量上限约束 */
  const changePaperCount = (type: PaperQType, delta: number) => {
    if (composing) return;
    const current = Number(paperCounts[type]) || 0;
    const others = totalPaperQuestions - current;
    const max = maxCountOfType(type);
    let target = Math.max(0, Math.min(max, current + delta));
    if (delta > 0) target = Math.max(current, Math.min(target, MAX_TOTAL_QUESTIONS - others));
    if (target === current) {
      if (delta > 0 && current >= max) message.info(`该题库${QUESTION_TYPE_META[type]?.label || ''}题最多可选 ${max} 道`);
      else if (delta > 0 && totalPaperQuestions >= MAX_TOTAL_QUESTIONS) message.info(`整卷最多 ${MAX_TOTAL_QUESTIONS} 题`);
      return;
    }
    const next = { ...paperCounts, [type]: target };
    const nextTotal = commitPaperCounts(next);
    const totalNote = nextTotal !== paperTotalScore ? `（总分调整为 ${nextTotal} 分）` : '';
    if (draft) {
      /* 题量变化后原草稿排布与分值已失效，避免按旧题量误发布 */
      sort.cancelDrag();
      setDraft(null);
      setExpandedId('');
      message.info(`题量已调整${totalNote}，请重新生成试卷`);
    } else if (nextTotal !== paperTotalScore) {
      message.info(`题量已调整，总分已调整为 ${nextTotal} 分`);
    }
  };

  const handleBankChange = (v: string) => {
    setBankId(v);
    /* 切换题库：先清空旧评分，useEffect 会加载新题库缓存或自动触发 AI 评估 */
    setAiScores({});
    setAiEvalBankId('');
    setAiEvalStatus('idle');
    /* 切换来源题库后，已生成的旧题库草稿作废，题量按新题库可选题量收敛 */
    sort.cancelDrag();
    setDraft(null);
    setExpandedId('');
    /* 按题库选题抽屉绑定当前来源题库：切换题库时关闭并清空已加载题目与勾选 */
    pickerReqRef.current += 1;
    setPickerOpen(false);
    setPickerQuestions([]);
    setPickerTotal(0);
    setPickerLoading(false);
    setPickerLoadingMore(false);
    setPickerError(false);
    setPickerExpandedId('');
    setPickerType('all');
    setPickedIds([]);
    const b = banks.find((x) => x.id === v);
    setExamTitle(`${b?.title || '本周'} · 周五 20 分钟周考`);
    const next = fitCountsToBank(paperCounts, b?.typeCounts);
    commitPaperCounts(next);
  };

  const toggleWeek = (wk: string) => {
    setSelectedWeeks((prev) => (prev.includes(wk) ? prev.filter((x) => x !== wk) : [...prev, wk]));
  };

  const handleGenerateBank = async () => {
    if (!currentPlan) {
      message.warning('请先在「方案题库」上传学习方案');
      return;
    }
    if (!selectedWeeks.length) {
      message.warning('请至少勾选一个要生成的周次章节');
      return;
    }
    setGenerating(true);
    try {
      const r = await endpoints.v2AiGenerateBank({
        planId: currentPlan.id,
        weekKeys: selectedWeeks
      });
      setGenResult(r);
      message.success(`已按原题顺序发布 ${r.count} 套章节题库（共 ${r.totalQuestions} 道真题）`);
      load();
    } finally {
      setGenerating(false);
    }
  };

  /**
   * 按题库选题：逐页拉取来源题库全部题目（含选项/答案/解析），加载过程中持续追加；
   * 关闭抽屉或切换题库后，过期请求结果直接丢弃。
   */
  const loadPickerQuestions = async (targetBankId: string) => {
    const reqId = pickerReqRef.current + 1;
    pickerReqRef.current = reqId;
    setPickerLoading(true);
    setPickerLoadingMore(false);
    setPickerError(false);
    setPickerQuestions([]);
    setPickerTotal(0);
    let loaded = 0;
    let total = 0;
    try {
      for (let page = 1; page <= PICKER_MAX_PAGES; page += 1) {
        const r = await endpoints.v2PreviewBank(targetBankId, `page=${page}&pageSize=${PICKER_PAGE_SIZE}`);
        if (pickerReqRef.current !== reqId) return;
        const items: any[] = Array.isArray(r?.items) ? r.items : [];
        if (page === 1) {
          const rawTotal = Number(r?.total);
          total = Number.isFinite(rawTotal) && rawTotal >= items.length ? rawTotal : items.length;
          setPickerTotal(total);
          setPickerQuestions(items);
          setPickerLoading(false);
        } else if (items.length) {
          setPickerQuestions((prev) => {
            const seen = new Set(prev.map((x) => String(x.id)));
            return [...prev, ...items.filter((x) => !seen.has(String(x.id)))];
          });
        }
        loaded += items.length;
        if (!items.length || loaded >= total || items.length < PICKER_PAGE_SIZE) break;
        setPickerLoadingMore(true);
      }
      if (pickerReqRef.current !== reqId) return;
      setPickerLoading(false);
      setPickerLoadingMore(false);
    } catch {
      if (pickerReqRef.current !== reqId) return;
      setPickerLoading(false);
      setPickerLoadingMore(false);
      setPickerError(true);
    }
  };

  const openQuestionPicker = () => {
    if (!bankId || !currentBank) {
      message.warning('请先选择来源题库');
      return;
    }
    setPickerExpandedId('');
    setPickerType('all');
    setPickerOpen(true);
    loadPickerQuestions(bankId);
  };

  /* 切换题型筛选：收起已展开详情并回到列表顶部；已勾选题目跨筛选保留，底部计数不变 */
  const changePickerType = (type: 'all' | PaperQType) => {
    if (type === pickerType) return;
    setPickerType(type);
    setPickerExpandedId('');
    const scroller = pickerListRef.current?.closest('.ant-drawer-body') as HTMLElement | null;
    if (scroller) scroller.scrollTop = 0;
  };

  /* 关闭抽屉仅中断在途加载并保留已勾选结果，重新打开同一题库时可继续勾选 */
  const closeQuestionPicker = () => {
    pickerReqRef.current += 1;
    setPickerOpen(false);
    setPickerLoading(false);
    setPickerLoadingMore(false);
  };

  const togglePickQuestion = (qid: string) => {
    if (pickedIds.includes(qid)) {
      setPickedIds(pickedIds.filter((x) => x !== qid));
      return;
    }
    if (pickedIds.length >= MAX_TOTAL_QUESTIONS) {
      message.info(`整卷最多 ${MAX_TOTAL_QUESTIONS} 题`);
      return;
    }
    setPickedIds([...pickedIds, qid]);
  };

  /** 把勾选的题目按固定题型顺序（单选→多选→判断→论述）组卷，沿用当前目标总分规划同题型统一单题分值 */
  const handleComposeFromPicked = () => {
    if (!currentBank) {
      message.warning('请先选择来源题库');
      return;
    }
    const pickedSet = new Set(pickedIds.map(String));
    const picked = pickerQuestions.filter((q) => pickedSet.has(String(q.id)));
    if (!picked.length) {
      message.warning('请先点击题目右侧的圆框勾选要组卷的题目');
      return;
    }
    const rankOf = (type: string) => {
      const idx = TYPE_ORDER.indexOf(type as PaperQType);
      return idx < 0 ? TYPE_ORDER.length : idx;
    };
    if (picked.some((q) => !TYPE_ORDER.includes(q.type))) {
      message.warning('所选题目包含暂不支持的题型，请取消勾选后再组卷');
      return;
    }
    const ordered = picked.slice().sort((a, b) => rankOf(String(a.type)) - rankOf(String(b.type)));
    const counts: Record<PaperQType, number> = { single: 0, multiple: 0, judge: 0, essay: 0 };
    ordered.forEach((q) => {
      counts[q.type as PaperQType] += 1;
    });
    let targetTotal = paperTotalScore;
    let scorePlan = allocatePaperScoreTable(counts, targetTotal);
    if (isPaperScorePlanError(scorePlan)) {
      const fit = resolveFeasiblePaperTotal(counts, targetTotal);
      if (fit) {
        targetTotal = fit.totalScore;
        scorePlan = allocatePaperScoreTable(counts, targetTotal);
      }
    }
    if (isPaperScorePlanError(scorePlan)) {
      const base = allocatePaperScoreTable(counts);
      if (isPaperScorePlanError(base)) {
        message.warning(base.error);
        return;
      }
      targetTotal = base.totalScore;
      scorePlan = base;
    }
    const unitScores = scorePlan.unitScores;
    const items: DraftQuestion[] = ordered.map((q) => ({
      id: String(q.id),
      type: String(q.type),
      difficulty: q.difficulty || '',
      stem: q.stem,
      options: q.options || [],
      answer: q.answer,
      analysis: q.analysis || '',
      score: unitScores[q.type as PaperQType] || 0,
      wrongCount: Number(q.wrongCount) || 0
    }));
    const title = examTitle.trim() || `${currentBank.title || '本周'} · 周五 20 分钟周考`;
    sort.cancelDrag();
    setDraft({
      bankId,
      bankTitle: currentBank.title || '',
      title,
      items,
      initialIds: items.map((q) => q.id),
      composition: {
        single: counts.single,
        multiple: counts.multiple,
        judge: counts.judge,
        essay: counts.essay,
        totalQuestions: items.length,
        totalScore: targetTotal,
        duration: 20,
        source: 'manual_pick',
        bankId,
        bankTitle: currentBank.title || '',
        unitScores
      }
    });
    setExpandedId('');
    setPickedIds([]);
    pickerReqRef.current += 1;
    setPickerOpen(false);
    setPickerLoading(false);
    setPickerLoadingMore(false);
    setArrangeOpen(true);
    if (targetTotal !== paperTotalScore) {
      message.info(`所选 ${items.length} 题无法恰好凑出 ${paperTotalScore} 分，已按最接近的 ${targetTotal} 分规划每题分值`);
    } else {
      message.success(`已按所选 ${items.length} 题生成试卷，可调整题序后移交试卷库`);
    }
  };

  /* 点击蓝色「发布试卷」：只生成试卷草稿并展示完整排布，不直接落库；待管理员调整题序后再确认发布 */
  const handleComposeExam = async () => {
    if (!bankId) {
      message.warning('请选择要绑定的题库');
      return;
    }
    if (totalPaperQuestions <= 0) {
      message.warning('试卷至少需要 1 道题，请先增加题量');
      return;
    }
    setComposing(true);
    try {
      const b = banks.find((x) => x.id === bankId);
      const fallbackTitle = `${b?.title || '本周'} · 周五 20 分钟周考`;
      const r = await endpoints.v2ComposeExamDraft({
        bankId,
        title: examTitle.trim() || fallbackTitle,
        wrongBoostRatio: wrongBoost / 100,
        totalScore: totalPaperScore,
        aiScores: aiEvalBankId === bankId ? aiScores : undefined,
        counts: {
          single: paperCounts.single,
          multiple: paperCounts.multiple,
          judge: paperCounts.judge,
          essay: paperCounts.essay
        }
      });
      const rawItems: any[] = Array.isArray(r?.items) ? r.items : [];
      if (!rawItems.length) {
        message.warning('该题库暂无可用于组卷的试题');
        return;
      }
      /* 以服务端组卷结果为准回写题量与总分（如题库实际题量不足时收敛），但不改写管理员已调好的其他题型 */
      if (r?.composition) {
        const serverTotal = Number(r.composition.totalScore);
        if (Number.isInteger(serverTotal) && serverTotal > 0 && serverTotal !== totalPaperScore) {
          setPaperTotalScore(serverTotal);
          persistPaperTotal(serverTotal);
        }
        setPaperCounts((prev) => {
          const merged = { ...prev };
          for (const t of TYPE_ORDER) {
            const val = Number(r.composition[t]);
            if (Number.isInteger(val) && val >= 0) merged[t] = val;
          }
          const fitted = fitCountsToBank(merged, r?.availableByType || b?.typeCounts);
          persistPaperCounts(fitted);
          return fitted;
        });
      }
      const items: DraftQuestion[] = rawItems.map((q: any) => ({
        id: String(q.id),
        type: q.type,
        difficulty: q.difficulty || '',
        stem: q.stem,
        options: q.options || [],
        answer: q.answer,
        analysis: q.analysis || '',
        score: q.score,
        wrongCount: q.wrongCount || 0
      }));
      setDraft({
        bankId,
        bankTitle: r?.bankTitle || b?.title || '',
        title: r?.title || examTitle.trim() || fallbackTitle,
        items,
        initialIds: items.map((q) => q.id),
        composition: r?.composition || {}
      });
        setExpandedId('');
      setArrangeOpen(true);
    } finally {
      setComposing(false);
    }
  };

  /**
   * 乱序调整：整卷顺序固定为 单选 → 多选 → 判断 → 论述，绝不跨题型打乱；
   * 仅对每个题型分组内部做 Fisher–Yates 洗牌（至少一组长度 ≥2 时保证顺序发生变化）。
   */
  const shuffleDraft = () => {
    if (!draft || draft.items.length < 2) return;
    sort.cancelDrag();
    const grouped: DraftQuestion[] = [];
    let shufflable = false;
    for (const t of TYPE_ORDER) {
      const group = draft.items.filter((q) => q.type === t);
      if (!group.length) continue;
      if (group.length > 1) {
        shufflable = true;
        let shuffled = group.slice();
        for (let attempt = 0; attempt < 12; attempt += 1) {
          shuffled = group.slice();
          for (let i = shuffled.length - 1; i > 0; i -= 1) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
          }
          if (shuffled.some((q, i) => q.id !== group[i].id)) break;
        }
        grouped.push(...shuffled);
      } else {
        grouped.push(...group);
      }
    }
    /* 非标准题型兜底（理论上不会出现）：保持原顺序排到最后 */
    const knownTypes = new Set<string>(TYPE_ORDER);
    grouped.push(...draft.items.filter((q) => !knownTypes.has(q.type)));
    if (!shufflable) {
      message.info('各题型均只有 1 道题，无需乱序');
      return;
    }
    setDraft({ ...draft, items: grouped });
    setLiveMsg('已按题型分组乱序：各题型内部重新排列，整卷顺序保持单选、多选、判断、论述');
    message.success('已打乱各题型内部顺序（顺序仍为 单选 → 多选 → 判断 → 论述）');
  };

  const restoreDefaultOrder = () => {
    if (!draft) return;
    sort.cancelDrag();
    setDraft((prev) => {
      if (!prev) return prev;
      const byId = new Map(prev.items.map((q) => [q.id, q]));
      const restored = prev.initialIds.map((id) => byId.get(id)).filter(Boolean) as DraftQuestion[];
      return { ...prev, items: restored };
    });
    setLiveMsg('已恢复默认题序');
    message.success('已恢复默认题序');
  };

  /** 把生成好的试卷（按调整后的题序）移交到试卷库，不直接发布；学生端此时还不可见 */
  const handleSaveToLibrary = async () => {
    if (!draft || !draft.items.length) return;
    setPublishing(true);
    try {
      const b = banks.find((x) => x.id === draft.bankId);
      const fallbackTitle = `${b?.title || draft.bankTitle || '本周'} · 周五 20 分钟周考`;
      const r = await endpoints.v2SavePaperToLibrary({
        bankId: draft.bankId,
        title: examTitle.trim() || draft.title || fallbackTitle,
        totalScore: draftTotalScore,
        questionIds: draft.items.map((q) => q.id)
      });
      sort.cancelDrag();
      setArrangeOpen(false);
      setDraft(null);
      setExpandedId('');
      setLibStatus('active');
      loadLibrary('active');
      setMode('library');
      const count = r?.item?.questionCount ?? draft.items.length;
      message.success(`试卷已移交到试卷库（${count} 题），可在试卷库预览并发布`);
    } finally {
      setPublishing(false);
    }
  };

  /** 预览试卷库中的试卷（完整题目、选项、参考答案与解析） */
  const openLibraryPreview = (paper: any) => {
    setPreviewOpen(true);
    setPreviewPaper(null);
    setPreviewExpandedId('');
    setPreviewLoading(true);
    endpoints
      .v2PaperLibraryDetail(paper.id)
      .then((r: any) => {
        if (r?.paper) {
          setPreviewPaper(r.paper);
        } else {
          message.error('试卷预览加载失败');
          setPreviewOpen(false);
        }
      })
      .catch(() => {
        message.error('试卷预览加载失败');
        setPreviewOpen(false);
      })
      .finally(() => setPreviewLoading(false));
  };

  /** 发布试卷：先打开时间设置抽屉（起始 / 截止），确认后正式生成考试并同步学生端 */
  const openPublishSchedule = (paper: any) => {
    const d = defaultExamSchedule();
    setSchedTarget(paper);
    setSchedMode('publish');
    setSchedStart(d.start);
    setSchedEnd(d.end);
    setSchedError('');
    setSchedOpen(true);
  };

  /** 调整已发布试卷的考试时间：起始 / 截止同步到学生端大厅、详情与进行中答卷截止 */
  const openAdjustSchedule = (paper: any) => {
    const d = defaultExamSchedule();
    setSchedTarget(paper);
    setSchedMode('adjust');
    setSchedStart(paper?.startAt ? toDateTimeLocal(paper.startAt) : d.start);
    setSchedEnd(paper?.endAt ? toDateTimeLocal(paper.endAt) : d.end);
    setSchedError('');
    setSchedOpen(true);
  };

  const closeSchedule = () => {
    if (schedSaving) return;
    setSchedOpen(false);
    setSchedTarget(null);
  };

  /** 快捷设置截止时间：以当前所选开始时间为起点，自动填写 X 小时后截止 */
  const applyEndAfterHours = (hours: number) => {
    const base = schedStart ? new Date(schedStart) : new Date();
    const baseMs = Number.isFinite(base.getTime()) ? base.getTime() : Date.now();
    setSchedEnd(toDateTimeLocal(new Date(baseMs + hours * 3600 * 1000)));
    setSchedError('');
  };

  const submitSchedule = async () => {
    const paper = schedTarget;
    if (!paper || schedSaving) return;
    const startDate = schedStart ? new Date(schedStart) : null;
    const endDate = schedEnd ? new Date(schedEnd) : null;
    if (!startDate || !Number.isFinite(startDate.getTime())) {
      setSchedError('请选择考试开始时间');
      return;
    }
    if (!endDate || !Number.isFinite(endDate.getTime())) {
      setSchedError('请选择考试截止时间');
      return;
    }
    if (endDate.getTime() <= startDate.getTime()) {
      setSchedError('截止时间必须晚于开始时间');
      return;
    }
    setSchedError('');
    setSchedSaving(true);
    setPublishingId(paper.id);
    const isPublish = schedMode === 'publish';
    try {
      const payload = { startAt: startDate.toISOString(), endAt: endDate.toISOString() };
      if (isPublish) {
        await endpoints.v2PublishLibraryPaper(paper.id, payload);
        message.success('试卷已发布，学生端已同步考试开始与截止时间');
      } else {
        await endpoints.v2AdjustLibraryPaperTime(paper.id, payload);
        message.success('考试时间已更新，学生端已同步');
      }
      setSchedOpen(false);
      setSchedTarget(null);
      loadLibrary(libStatus);
      setReloadKey((k) => k + 1);
    } catch (e: any) {
      setSchedError((e && (e.message || e.msg)) || '操作失败，请检查网络后重试');
    } finally {
      setSchedSaving(false);
      setPublishingId('');
    }
  };

  /** 试卷库操作统一执行：按钮级 loading、成功提示、刷新列表；失败提示由接口层统一弹出 */
  const runLibraryAction = async (paper: any, action: () => Promise<any>, okMsg: string) => {
    setLibraryOpId(paper.id);
    try {
      await action();
      message.success(okMsg);
      loadLibrary(libStatus);
    } catch {
      /* 错误提示由接口层统一弹出 */
    } finally {
      setLibraryOpId('');
    }
  };

  /** 撤回发布：仅无答卷的已发布试卷可撤回，撤下学生端考试并退回待发布 */
  const handleWithdrawLibraryPaper = (paper: any) => {
    modal.confirm({
      title: '撤回发布',
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          确认撤回《<b>{paper.title}</b>》的发布？<br />
          撤回后学生端考试大厅将立即下架该考试，试卷退回“待发布”，可重新发布；已有学生作答的试卷不能撤回，请改用归档。
        </div>
      ),
      okText: '确认撤回',
      cancelText: '取消',
      onOk: () =>
        runLibraryAction(paper, () => endpoints.v2WithdrawLibraryPaper(paper.id), '已撤回发布，试卷退回待发布')
    });
  };

  /** 归档试卷：移出正常试卷库列表，可在“已归档”中查看并撤退；已发布考试同时从学生端下架 */
  const handleArchiveLibraryPaper = (paper: any) => {
    const published = paper.status === 'published';
    modal.confirm({
      title: '归档试卷',
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          确认归档《<b>{paper.title}</b>》？<br />
          归档后该试卷将从正常试卷库列表移出，可在“已归档”中查看并撤回。
          {published ? '已发布试卷会同步从学生端考试大厅下架，历史答卷与成绩保留。' : ''}
        </div>
      ),
      okText: '确认归档',
      cancelText: '取消',
      onOk: () => runLibraryAction(paper, () => endpoints.v2ArchiveLibraryPaper(paper.id), '试卷已归档')
    });
  };

  /** 撤回归档：恢复到待发布，重新出现在正常试卷库列表 */
  const handleRestoreLibraryPaper = (paper: any) => {
    modal.confirm({
      title: '撤回归档',
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          确认撤回归档《<b>{paper.title}</b>》？<br />
          撤回后试卷恢复为“待发布”并重新出现在试卷库列表；归档时下架的考试不会自动重新上架，如需发布请重新点击“发布试卷”。
        </div>
      ),
      okText: '确认撤回',
      cancelText: '取消',
      onOk: () => runLibraryAction(paper, () => endpoints.v2RestoreLibraryPaper(paper.id), '已撤回归档，恢复为待发布')
    });
  };

  /** 删除试卷：软删除，列表与详情不再返回；已有答卷的试卷不允许删除，需归档保留成绩 */
  const handleDeleteLibraryPaper = (paper: any) => {
    modal.confirm({
      title: '删除试卷',
      content: (
        <div style={{ fontSize: 13, lineHeight: 1.7 }}>
          确认删除《<b>{paper.title}</b>》？<br />
          删除后该试卷不再出现在试卷库列表和预览中，且不可恢复；已有答卷的试卷不能删除，请使用归档保留成绩。
        </div>
      ),
      okText: '确认删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => runLibraryAction(paper, () => endpoints.v2DeleteLibraryPaper(paper.id), '试卷已删除')
    });
  };

  const draftTypeCount = (type: string) => (draft ? draft.items.filter((q) => q.type === type).length : 0);
  const draftScoreRangeOf = (type: string) => {
    const scores = (draft?.items || []).filter((q) => q.type === type).map((q) => Number(q.score) || 0);
    if (!scores.length) return '';
    const min = Math.min(...scores);
    const max = Math.max(...scores);
    return min === max ? `每题 ${min} 分` : `每题 ${min}–${max} 分`;
  };
  const draftTotalScore = draft ? draft.items.reduce((sum, q) => sum + (Number(q.score) || 0), 0) : 0;
  const orderChanged = !!draft && draft.items.map((q) => q.id).join('|') !== draft.initialIds.join('|');

  /* 拖拽过程中的预览派生值：只影响让位位移、序号与浮层，不改动 draft 本身，松手后才提交 */
  const dragActive = !!draft && !!sort.draggingId && sort.fromIndex != null && sort.overIndex != null;
  const dragFrom = sort.fromIndex ?? 0;
  const dragOver = sort.overIndex ?? 0;
  const dragPosById = new Map<string, number>();
  if (dragActive && draft) {
    const order = draft.items.map((q) => q.id);
    const [movedId] = order.splice(dragFrom, 1);
    order.splice(dragOver, 0, movedId);
    order.forEach((id, i) => dragPosById.set(id, i));
  }
  const dragGhostItem = dragActive && draft ? draft.items.find((q) => q.id === sort.draggingId) : null;
  const shiftOfItem = (idx: number, id: string): number => {
    if (!dragActive || id === sort.draggingId) return 0;
    if (dragFrom < dragOver && idx > dragFrom && idx <= dragOver) return -sort.dragSpan;
    if (dragFrom > dragOver && idx >= dragOver && idx < dragFrom) return sort.dragSpan;
    return 0;
  };

  return (
    <>
      <div className="zm-seg zm-seg-3" data-swipe-tabs role="tablist" aria-label="组卷视图切换">
        <button type="button" className={mode === 'generate' ? 'on' : ''} onClick={() => setMode('generate')}>
          发布题库
        </button>
        <button type="button" className={mode === 'compose' ? 'on' : ''} onClick={() => setMode('compose')}>
          生成试卷
        </button>
        <button type="button" className={mode === 'library' ? 'on' : ''} onClick={() => setMode('library')}>
          试卷库
        </button>
      </div>

      {mode === 'generate' ? (
        <div className="m-card">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>学习方案</div>
              <MobileSelectSheet
                value={planId}
                onChange={(v) => {
                  setPlanId(v);
                  const p = plans.find((x) => x.id === v);
                  setSelectedWeeks(p?.weeks?.[0] ? [p.weeks[0].weekKey] : []);
                }}
                placeholder="选择学习方案"
                title="选择学习方案"
                ariaLabel="选择学习方案"
                options={plans.map((p) => ({
                  value: p.id,
                  label: p.title,
                  desc: `${p.weekCount || 0} 周 · ${(p.weeks || []).length} 个周次`
                }))}
              />
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563' }}>
                  选择周次（{selectedWeeks.length}/{planWeeks.length}）
                </span>
                {planWeeks.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedWeeks(selectedWeeks.length === planWeeks.length ? [] : planWeeks.map((w) => w.weekKey))
                    }
                    style={{ border: 'none', background: 'transparent', color: '#1677ff', fontSize: 12, fontWeight: 700, cursor: 'pointer' }}
                  >
                    {selectedWeeks.length === planWeeks.length ? '取消全选' : '全选全部周次'}
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                {planWeeks.map((w) => {
                  const checked = selectedWeeks.includes(w.weekKey);
                  return (
                    <button
                      key={w.weekKey}
                      type="button"
                      onClick={() => toggleWeek(w.weekKey)}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '10px 12px',
                        borderRadius: 10,
                        border: `1.5px solid ${checked ? '#1677ff' : '#e5ebf3'}`,
                        background: checked ? '#edf5ff' : '#fafcff',
                        textAlign: 'left',
                        cursor: 'pointer'
                      }}
                    >
                      <span style={{ fontSize: 13.5, fontWeight: 700, color: checked ? '#1677ff' : '#111827' }}>
                        {w.weekLabel} · {w.chapterName}
                      </span>
                      <span style={{ fontSize: 12, color: '#6b788e' }}>{w.questionCount} 题</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <button
              type="button"
              disabled={generating || !selectedWeeks.length}
              onClick={handleGenerateBank}
              style={{
                width: '100%',
                height: 44,
                borderRadius: 999,
                border: 'none',
                background: '#1677ff',
                color: '#fff',
                fontSize: 14.5,
                fontWeight: 700,
                cursor: 'pointer'
              }}
            >
              {generating ? '发布中…' : `发布所选 ${selectedWeeks.length} 周题库`}
            </button>
          </div>

          {genResult && (
            <div style={{ marginTop: 12, padding: 12, borderRadius: 10, background: '#ecfdf5', color: '#059669', fontSize: 13 }}>
              <CheckCircleFilled style={{ marginRight: 6 }} />
              已发布 <b>{genResult.count}</b> 套题库（共 {genResult.totalQuestions} 题）
            </div>
          )}
        </div>
      ) : mode === 'compose' ? (
        <div className="m-card">
          <div className="paper-card-hd">
            <b>标准周考</b>
            <button
              type="button"
              className="paper-setup-toggle"
              aria-expanded={setupOpen}
              aria-controls="paper-setup-panel"
              onClick={() => setSetupOpen((v) => !v)}
            >
              {setupOpen ? '收起设置' : '设置题目数量'}
            </button>
          </div>

          {setupOpen && (
            <div className="paper-setup-panel" id="paper-setup-panel">
              <div className="paper-setup-total">
                <span>总分</span>
                <input
                  className="paper-total-input"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  aria-label="试卷总分（输入后确定，各题型每题分值自动规划）"
                  value={totalInput}
                  disabled={composing}
                  onChange={(e) => setTotalInput(String(e.target.value || '').replace(/[^\d]/g, '').slice(0, 4))}
                  onBlur={commitTotalInput}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setTotalInput(String(paperTotalScore));
                      e.currentTarget.blur();
                    }
                  }}
                />
                <span>分 · 20 分钟</span>
              </div>

              <div className="paper-type-grid">
                {PAPER_TYPE_DEFS.map(({ type, label }) => {
                  const count = Number(paperCounts[type]) || 0;
                  const max = maxCountOfType(type);
                  const atTotalMax = totalPaperQuestions >= MAX_TOTAL_QUESTIONS;
                  const subtotal = isPaperScorePlanError(paperScorePlan) ? 0 : paperScorePlan.subtotals[type];
                  const unitScore = scoreTable[type] || 0;
                  return (
                    <div key={type} className="paper-type-tile">
                      <div className="paper-type-stepper">
                        <button
                          type="button"
                          className="paper-type-step"
                          aria-label={`减少${label}题`}
                          disabled={composing || count <= 0}
                          onClick={() => changePaperCount(type, -1)}
                        >
                          −
                        </button>
                        <b className="paper-type-count">
                          {count}
                          <i>题</i>
                        </b>
                        <button
                          type="button"
                          className="paper-type-step"
                          aria-label={`增加${label}题`}
                          disabled={composing || count >= max || atTotalMax}
                          onClick={() => changePaperCount(type, 1)}
                        >
                          +
                        </button>
                      </div>
                      <span className="paper-type-label">
                        {label} {subtotal}分
                      </span>
                      <span className="paper-type-unit">
                        {unitScore > 0 ? `每题 ${unitScore} 分` : '未选题'}
                      </span>
                    </div>
                  );
                })}
              </div>
              <div className="paper-type-hint">
                共 {totalPaperQuestions} 题 · 点 − / + 调题量 · 改总分后自动规划各题型统一单题分值 · 顺序固定：单选→多选→判断→论述
              </div>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>来源题库</div>
              <MobileSelectSheet
                value={bankId}
                onChange={handleBankChange}
                placeholder="选择题库"
                title="来源题库"
                ariaLabel="来源题库"
                options={banks.map((b) => ({
                  value: b.id,
                  label: b.title,
                  desc: `${b.planTitle ? `${b.planTitle} · ` : ''}${b.questionCount ?? 0} 题`
                }))}
              />
            </div>

            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>考试名称</div>
              <Input size="large" value={examTitle} onChange={(e) => setExamTitle(e.target.value)} />
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700, color: '#4b5563' }}>
                <span>高频错题占比</span>
                <b style={{ color: '#1677ff' }}>{wrongBoost}%</b>
              </div>
              <Slider min={0} max={80} step={5} value={wrongBoost} onChange={setWrongBoost} />
            </div>

            <button
              type="button"
              disabled={composing}
              onClick={handleComposeExam}
              style={{
                width: '100%',
                height: 44,
                borderRadius: 999,
                border: 'none',
                background: '#1677ff',
                color: '#fff',
                fontSize: 14.5,
                fontWeight: 700,
                cursor: 'pointer'
              }}
            >
              {composing ? '正在生成试卷…' : draft ? '重新生成试卷' : '生成试卷'}
            </button>

            <button
              type="button"
              className="paper-pick-entry"
              disabled={composing || !currentBank}
              onClick={openQuestionPicker}
              aria-label="按题库题目出题：查看来源题库全部题目，勾选后组卷"
            >
              <span className="paper-pick-entry-icon">
                <UnorderedListOutlined />
              </span>
              <span className="paper-pick-entry-text">
                <b>按题库题目出题</b>
                <small>
                  {currentBank
                    ? `共 ${currentBank.questionCount ?? 0} 题 · 逐题查看并勾选组卷`
                    : '请先选择来源题库，再逐题勾选组卷'}
                </small>
              </span>
              <RightOutlined className="paper-pick-entry-arrow" />
            </button>
          </div>

          {draft && !arrangeOpen && (
            <div className="paper-draft-pending">
              <div>
                <b>
                  试卷已生成（{draft.items.length} 题 / {draftTotalScore} 分）
                </b>
                <span>尚未移交试卷库，可在各题型内调整题序后移交到试卷库。</span>
              </div>
              <div className="paper-draft-pending-actions">
                <button type="button" className="kb-pill-btn soft" onClick={() => setArrangeOpen(true)}>
                  继续调整题序
                </button>
                <button type="button" className="kb-pill-btn gray" onClick={() => setDraft(null)}>
                  放弃草稿
                </button>
              </div>
            </div>
          )}

          <div className="paper-draft-pending" style={{ marginTop: 12 }}>
            <div>
              <b>生成流程</b>
              <span>
                点击「生成试卷」自动组卷，或点击「按题库题目出题」逐题勾选组卷 → 核对并调整题序 → 移交到试卷库 → 在试卷库中预览并发布，发布后学生端即收到该考试。
              </span>
            </div>
          </div>
        </div>
      ) : (
        <div className="paper-library">
          <div className="paper-lib-top">
            <div>
              <b>试卷库</b>
              <span>
                {libStatus === 'archived'
                  ? `已归档 ${libCounts.archivedCount} 份`
                  : `共 ${libCounts.draftCount + libCounts.publishedCount} 份${
                      libCounts.publishedCount ? ` · 已发布 ${libCounts.publishedCount} 份` : ''
                    }${libCounts.draftCount ? ` · 待发布 ${libCounts.draftCount} 份` : ''}`}
              </span>
            </div>
            <button
              type="button"
              className="kb-pill-btn soft"
              onClick={() => loadLibrary(libStatus)}
              disabled={libraryLoading}
            >
              <ReloadOutlined />
              {libraryLoading ? '刷新中…' : '刷新'}
            </button>
          </div>

          <div className="paper-lib-tabs" role="tablist" aria-label="试卷库状态筛选">
            <button
              type="button"
              role="tab"
              aria-selected={libStatus === 'active'}
              className={libStatus === 'active' ? 'on' : ''}
              onClick={() => switchLibStatus('active')}
            >
              正常试卷（{libCounts.draftCount + libCounts.publishedCount}）
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={libStatus === 'archived'}
              className={libStatus === 'archived' ? 'on' : ''}
              onClick={() => switchLibStatus('archived')}
            >
              已归档（{libCounts.archivedCount}）
            </button>
          </div>

          {libraryLoading && !library.length ? (
            <div className="m-card paper-lib-empty">正在加载试卷库…</div>
          ) : libraryError && !library.length ? (
            <div className="m-card paper-lib-empty">
              试卷库加载失败，
              <button type="button" className="paper-lib-link" onClick={() => loadLibrary(libStatus)}>
                点击重试
              </button>
            </div>
          ) : !library.length ? (
            <div className="m-card paper-lib-empty">
              {libStatus === 'archived'
                ? '暂无已归档试卷。归档后的试卷会出现在这里，可撤回归档或删除。'
                : '试卷库暂无试卷。请先在「生成试卷」中生成试卷并移交到试卷库。'}
            </div>
          ) : (
            library.map((p) => {
              const archived = p.status === 'archived';
              const published = p.status === 'published';
              const busy = libraryOpId === p.id || publishingId === p.id;
              const statusLabel = archived ? '已归档' : published ? '已发布' : '待发布';
              return (
                <div key={p.id} className="m-card paper-lib-card">
                  <div className="paper-lib-hd">
                    <b>{p.title}</b>
                    <span className={`paper-lib-status${published ? ' on' : ''}${archived ? ' archived' : ''}`}>
                      {statusLabel}
                    </span>
                  </div>
                  <div className="paper-lib-meta">
                    <span>来源题库：{p.bankTitle || '—'}</span>
                    <span>
                      {p.questionCount} 题 · {p.totalScore} 分 · {p.duration || 20} 分钟
                    </span>
                    <span>生成时间：{p.createdAt ? formatDateTime(p.createdAt) : '—'}</span>
                    {published && p.publishedAt ? <span>发布时间：{formatDateTime(p.publishedAt)}</span> : null}
                    {published ? (
                      <span className="paper-lib-sched">
                        {p.startAt || p.endAt
                          ? `考试时间：${formatDateTimeRange(p.startAt, p.endAt)}`
                          : '考试时间：未设置'}
                        <button
                          type="button"
                          className="paper-lib-link"
                          disabled={busy}
                          onClick={() => openAdjustSchedule(p)}
                        >
                          {p.startAt || p.endAt ? '修改时间' : '设置时间'}
                        </button>
                      </span>
                    ) : null}
                    {archived && p.archivedAt ? <span>归档时间：{formatDateTime(p.archivedAt)}</span> : null}
                  </div>
                  <div className="paper-lib-actions">
                    <button
                      type="button"
                      className="kb-pill-btn soft"
                      disabled={busy}
                      onClick={() => openLibraryPreview(p)}
                    >
                      预览
                    </button>
                    {archived ? (
                      <>
                        <button
                          type="button"
                          className="kb-pill-btn pri"
                          disabled={busy}
                          onClick={() => handleRestoreLibraryPaper(p)}
                        >
                          {libraryOpId === p.id ? '处理中…' : '撤回归档'}
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn danger"
                          disabled={busy}
                          onClick={() => handleDeleteLibraryPaper(p)}
                        >
                          删除
                        </button>
                      </>
                    ) : !published ? (
                      <>
                        <button
                          type="button"
                          className="kb-pill-btn pri"
                          disabled={busy}
                          onClick={() => openPublishSchedule(p)}
                        >
                          {publishingId === p.id ? '发布中…' : '发布试卷'}
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn gray"
                          disabled={busy}
                          onClick={() => handleArchiveLibraryPaper(p)}
                        >
                          归档
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn danger"
                          disabled={busy}
                          onClick={() => handleDeleteLibraryPaper(p)}
                        >
                          删除
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="kb-pill-btn gray"
                          disabled={busy}
                          onClick={() => handleWithdrawLibraryPaper(p)}
                        >
                          {libraryOpId === p.id ? '处理中…' : '撤回发布'}
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn gray"
                          disabled={busy}
                          onClick={() => handleArchiveLibraryPaper(p)}
                        >
                          归档
                        </button>
                        <button
                          type="button"
                          className="kb-pill-btn danger"
                          disabled={busy}
                          onClick={() => handleDeleteLibraryPaper(p)}
                        >
                          删除
                        </button>
                        <span className="paper-lib-done">
                          <CheckCircleFilled /> 学生端已收到考试
                        </span>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* 试卷排布：长按题目进入选中/拖拽态，拖动调整顺序，松开确认；保留一键乱序与恢复默认 */}
      <Drawer
        open={arrangeOpen && !!draft}
        onClose={() => {
          sort.cancelDrag();
          setArrangeOpen(false);
        }}
        placement="bottom"
        height="92vh"
        title={
          <div className="paper-drawer-title">
            <span>调整试卷题序</span>
            <small>
              共 {draft?.items.length || 0} 题 · {draftTotalScore} 分 · 20 分钟 · 移交试卷库前可调整题序
            </small>
          </div>
        }
        styles={{
          header: { padding: '12px 14px 8px' },
          body: { padding: '8px 14px 14px', background: '#f5f7fa' },
          footer: { padding: '10px 14px calc(10px + env(safe-area-inset-bottom, 0px))', background: '#fff' }
        }}
        footer={
          draft ? (
            <div className="paper-drawer-foot">
              <button
                type="button"
                className="kb-pill-btn gray"
                style={{ flex: 1, height: 44, justifyContent: 'center', fontSize: 14 }}
                onClick={() => {
                  sort.cancelDrag();
                  setArrangeOpen(false);
                }}
                disabled={publishing || !!sort.draggingId}
              >
                返回修改
              </button>
              <button
                type="button"
                className="kb-pill-btn pri"
                style={{ flex: 1.7, height: 44, justifyContent: 'center', fontSize: 14.5 }}
                onClick={handleSaveToLibrary}
                disabled={publishing || !!sort.draggingId}
              >
                {publishing ? '移交中…' : `移交到试卷库（${draft.items.length} 题）`}
              </button>
            </div>
          ) : null
        }
      >
        {draft && (
          <>
            <div className="paper-summary-card">
              <div className="paper-summary-line">
                <span>考试名称</span>
                <b>{examTitle.trim() || draft.title}</b>
              </div>
              <div className="paper-summary-tags">
                <span className="kb-tag gray">单选 {draftTypeCount('single')} 题</span>
                <span className="kb-tag gray">多选 {draftTypeCount('multiple')} 题</span>
                <span className="kb-tag gray">判断 {draftTypeCount('judge')} 题</span>
                <span className="kb-tag gray">论述 {draftTypeCount('essay')} 题</span>
                {draft.composition?.wrongBookPickedCount > 0 && (
                  <span className="kb-tag red">高频错题 {draft.composition.wrongBookPickedCount} 题</span>
                )}
              </div>
              <div className="paper-summary-note">
                {orderChanged
                  ? '题序已调整：移交试卷库并发布后，全班按当前顺序作答，开考不再自动打乱。'
                  : '整卷顺序固定为 单选 → 多选 → 判断 → 论述；长按题目或按住右侧抓手仅可在同题型内拖动，点击「乱序调整」也只会打乱各题型内部顺序。移交试卷库后可在试卷库预览并发布。'}
              </div>
            </div>

            <div className="paper-toolbar">
              <div>
                <b>试卷排布</b>
                <span>
                  {dragActive
                    ? dragOver === dragFrom
                      ? `已选中第 ${dragFrom + 1} 题 · 拖动到目标位置后松开确认`
                      : `已选中第 ${dragFrom + 1} 题 · 松开后放到第 ${dragOver + 1} 位`
                    : '长按题目在同题型内拖动，或按住右侧抓手拖动 · 点击查看详情'}
                </span>
              </div>
              <div className="paper-toolbar-actions">
                <button
                  type="button"
                  className="kb-pill-btn soft"
                  onClick={shuffleDraft}
                  title="仅在每个题型分组内部打乱顺序，不改变 单选→多选→判断→论述 的整卷顺序"
                  disabled={draft.items.length < 2 || !!sort.draggingId}
                >
                  <SwapOutlined />
                  乱序调整
                </button>
                <button
                  type="button"
                  className="kb-pill-btn gray"
                  onClick={restoreDefaultOrder}
                  disabled={!orderChanged || !!sort.draggingId}
                >
                  <ReloadOutlined />
                  恢复默认
                </button>
              </div>
            </div>

            <div
              className={`paper-q-list${dragActive ? ' is-sorting' : ''}`}
              ref={sort.listRef}
              onContextMenu={(e) => e.preventDefault()}
            >
              {draft.items.map((q, idx) => {
                const meta = QUESTION_TYPE_META[q.type] || { label: q.type || '题目', tone: 'gray' };
                const prevType = idx > 0 ? draft.items[idx - 1].type : '';
                const showGroupHd = q.type !== prevType;
                const open = expandedId === q.id;
                const isDragging = sort.draggingId === q.id;
                const isPressing = sort.pressingId === q.id;
                /* 拖动中按「松手后的最终顺序」显示序号，与落点预览保持一致 */
                const displayNo = dragActive ? (dragPosById.get(q.id) ?? idx) + 1 : idx + 1;
                const shift = shiftOfItem(idx, q.id);
                const itemClass = [
                  'paper-q-item',
                  open ? 'open' : '',
                  isPressing ? 'pressing' : '',
                  isDragging ? 'dragging-source' : ''
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <Fragment key={q.id}>
                    {showGroupHd && (
                      <div className="paper-q-group-hd" data-no-drag="true">
                        <b>{meta.label}题</b>
                        <span>
                          {draftTypeCount(q.type)} 题 · {draftScoreRangeOf(q.type)} · 仅本组内可调序
                        </span>
                      </div>
                    )}
                    <div
                      data-sort-id={q.id}
                      className={itemClass}
                      style={shift ? { transform: `translate3d(0, ${shift}px, 0)` } : undefined}
                      onPointerDown={(e) => sort.handlePointerDown(e, q.id)}
                      onTouchStart={(e) => sort.handleTouchStart(e, q.id)}
                    >
                    <div className="paper-q-row">
                      <div className="paper-q-no">{displayNo}</div>
                      <div
                        className="paper-q-content"
                        onClick={() => {
                          if (dragActive) return;
                          setExpandedId(open ? '' : q.id);
                        }}
                        role="button"
                        tabIndex={0}
                        aria-label={`第 ${displayNo} 题，${meta.label}，${q.score || 0} 分。长按可拖动调整顺序，或按住右侧抓手直接拖动；点击查看选项与答案`}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            if (!dragActive) setExpandedId(open ? '' : q.id);
                            return;
                          }
                          /* 键盘替代：Ctrl/Alt + 上下方向键微调一位，读屏由 liveMsg 播报 */
                          if ((e.altKey || e.ctrlKey || e.metaKey) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
                            e.preventDefault();
                            const to = idx + (e.key === 'ArrowUp' ? -1 : 1);
                            if (to >= 0 && to < draft.items.length) moveQuestion(idx, to);
                          }
                        }}
                      >
                        <div className="paper-q-meta">
                          <span className={`kb-tag ${meta.tone}`}>{meta.label}</span>
                          {q.difficulty && DIFFICULTY_LABEL[q.difficulty] ? (
                            <span className="kb-tag gray">{DIFFICULTY_LABEL[q.difficulty]}</span>
                          ) : null}
                          <span className="kb-tag gray">{q.score || 0} 分</span>
                          {q.wrongCount ? <span className="kb-tag red">高频错题</span> : null}
                          <span className="paper-q-fold">{open ? '收起' : '查看'}</span>
                        </div>
                        <div className="paper-q-stem">{q.stem}</div>
                        {open && (
                          <div className="paper-q-detail" onClick={(e) => e.stopPropagation()}>
                            {(q.options || []).length > 0 && (
                              <div className="paper-q-options">
                                {(q.options || []).map((o) => (
                                  <div key={o.id}>
                                    <b>{o.id}.</b> {o.content}
                                  </div>
                                ))}
                              </div>
                            )}
                            <div className="paper-q-answer">
                              <b>参考答案：</b>
                              {formatAnswer(q.answer)}
                            </div>
                            {q.analysis && (
                              <div className="paper-q-analysis">
                                <b>解析：</b>
                                {q.analysis}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      <span
                        className="paper-q-grip"
                        data-drag-handle="true"
                        aria-hidden="true"
                      >
                        <HolderOutlined />
                      </span>
                    </div>
                    </div>
                  </Fragment>
                );
              })}
            </div>
            <div className="paper-list-end">
              {dragActive
                ? '拖动中 · 松开手指确认新题序'
                : `共 ${draft.items.length} 题 · 长按题目或按住右侧抓手在同题型内拖动排序（单选 → 多选 → 判断 → 论述 顺序固定）`}
            </div>

            {/* 拖拽浮层：挂到 body，跟随手指移动，不拦截指针事件 */}
            {dragGhostItem &&
              sort.ghost &&
              createPortal(
                <div
                  className="paper-q-item paper-drag-ghost"
                  aria-hidden="true"
                  style={{
                    left: sort.ghost.left,
                    width: sort.ghost.width,
                    height: sort.ghost.height,
                    transform: `translate3d(0, ${sort.ghost.top}px, 0) scale(1.02)`
                  }}
                >
                  <div className="paper-q-row">
                    <div className="paper-q-no">{dragOver + 1}</div>
                    <div className="paper-q-content">
                      <div className="paper-q-meta">
                        <span className={`kb-tag ${(QUESTION_TYPE_META[dragGhostItem.type] || { tone: 'gray' }).tone}`}>
                          {(QUESTION_TYPE_META[dragGhostItem.type] || { label: dragGhostItem.type || '题目' }).label}
                        </span>
                        <span className="kb-tag gray">{dragGhostItem.score || 0} 分</span>
                        {dragGhostItem.wrongCount ? <span className="kb-tag red">高频错题</span> : null}
                        <span className="paper-q-drag-badge">拖动中 · 松开确认</span>
                      </div>
                      <div className="paper-q-stem">{dragGhostItem.stem}</div>
                    </div>
                  </div>
                </div>,
                document.body
              )}
          </>
        )}
      </Drawer>

      {/* 按题库题目出题：逐题浏览来源题库全部题目，点击题目展开详情，右侧圆框勾选后组卷 */}
      <Drawer
        open={pickerOpen}
        onClose={closeQuestionPicker}
        placement="bottom"
        height="92vh"
        title={
          <div className="paper-drawer-title">
            <span>按题库题目出题</span>
            <small>
              {currentBank?.title || '来源题库'}
              {' · '}
              {pickerLoading
                ? '正在加载题目…'
                : pickerLoadingMore
                  ? `已加载 ${pickerQuestions.length} / ${pickerTotal || '…'} 题`
                  : `共 ${pickerTotal || pickerQuestions.length} 题`}
            </small>
          </div>
        }
        styles={{
          header: { padding: '12px 14px 8px' },
          body: { padding: '8px 14px 14px', background: '#f5f7fa' },
          footer: { padding: '10px 14px calc(10px + env(safe-area-inset-bottom, 0px))', background: '#fff' }
        }}
        footer={
          <div className="paper-drawer-foot paper-pick-foot">
            <div className="paper-pick-foot-info">
              <b>
                {pickedIds.length}
                <i> 题</i>
              </b>
              <span>点击题目看详情 · 勾选右侧圆框组卷</span>
            </div>
            <button
              type="button"
              className="kb-pill-btn pri paper-pick-submit"
              disabled={!pickedIds.length}
              onClick={handleComposeFromPicked}
            >
              {pickedIds.length ? `组卷（${pickedIds.length} 题）` : '组卷'}
            </button>
          </div>
        }
      >
        <div className="paper-pick-top">
          <div>
            <b>题库题目</b>
            <span>
              {pickerLoading
                ? '正在加载题库题目…'
                : pickerError && !pickerQuestions.length
                  ? '题目加载失败，请点击右侧重试'
                  : pickerLoadingMore
                    ? `正在加载全部题目（已显示 ${pickerQuestions.length} / ${pickerTotal} 题）…`
                    : pickerType === 'all'
                      ? `按 第 1 题、第 2 题… 顺序排列，共 ${pickerQuestions.length} 题；点击题目查看详情，勾选右侧圆框加入试卷`
                      : `已筛选${QUESTION_TYPE_META[pickerType]?.label || ''}题 ${pickerFiltered.length} 道（题库共 ${pickerQuestions.length} 题）；勾选右侧圆框加入试卷`}
            </span>
          </div>
          {pickedIds.length > 0 ? (
            <button type="button" className="kb-pill-btn gray" onClick={() => setPickedIds([])}>
              清空已选
            </button>
          ) : null}
        </div>

        {pickerLoading && !pickerQuestions.length ? (
          <div className="m-card paper-pick-empty">
            <span className="paper-pick-loading">
              <span className="paper-pick-spin" />
              正在加载题库全部题目…
            </span>
          </div>
        ) : pickerError && !pickerQuestions.length ? (
          <div className="m-card paper-pick-empty">
            <p>题库题目加载失败，请检查网络后重试</p>
            <button
              type="button"
              className="kb-pill-btn soft"
              style={{ marginTop: 10 }}
              onClick={() => bankId && loadPickerQuestions(bankId)}
            >
              <ReloadOutlined />
              重新加载
            </button>
          </div>
        ) : !pickerQuestions.length ? (
          <div className="m-card paper-pick-empty">
            <p>该题库暂无题目，请先在「发布题库」中发布题库后再来选题。</p>
          </div>
        ) : (
          <>
            {/* 题型筛选：全部 / 单选 / 多选 / 判断 / 论述，点击只看对应题型，滚动时吸顶常驻 */}
            <div className="paper-pick-filter-bar">
              <div className="paper-pick-filters" role="tablist" aria-label="按题型筛选题目">
                <button
                  type="button"
                  role="tab"
                  aria-selected={pickerType === 'all'}
                  className={`paper-pick-chip${pickerType === 'all' ? ' on' : ''}`}
                  onClick={() => changePickerType('all')}
                >
                  全部<i>{pickerQuestions.length}</i>
                </button>
                {TYPE_ORDER.map((t) => {
                  const count = pickerTypeCounts[t] || 0;
                  return (
                    <button
                      key={t}
                      type="button"
                      role="tab"
                      aria-selected={pickerType === t}
                      className={`paper-pick-chip${pickerType === t ? ' on' : ''}`}
                      disabled={!count}
                      onClick={() => changePickerType(t)}
                    >
                      {QUESTION_TYPE_META[t]?.label || t}
                      <i>{count}</i>
                    </button>
                  );
                })}
              </div>
            </div>
            {pickerFiltered.length ? (
              <div className="paper-q-list paper-pick-list" ref={pickerListRef}>
                {pickerFiltered.map(({ q, no }) => {
                  const qid = String(q.id);
                  const picked = pickedIds.includes(qid);
                  const open = pickerExpandedId === qid;
                  const meta = QUESTION_TYPE_META[q.type] || { label: q.type || '题目', tone: 'gray' };
                  const itemClass = [
                    'paper-q-item',
                    'paper-pick-item',
                    `pick-type-${q.type}`,
                    open ? 'open' : '',
                    picked ? 'picked' : ''
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <div key={qid} className={itemClass}>
                      <div className="paper-q-row">
                        <div className="paper-pick-no">第 {no} 题</div>
                        <div
                          className="paper-q-content"
                          role="button"
                          tabIndex={0}
                          aria-expanded={open}
                          aria-label={`第 ${no} 题，${meta.label}${picked ? '，已勾选' : ''}。点击${open ? '收起' : '查看'}题目详情`}
                          onClick={() => setPickerExpandedId(open ? '' : qid)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setPickerExpandedId(open ? '' : qid);
                            }
                          }}
                        >
                          <div className="paper-q-meta">
                            <span className={`kb-tag ${meta.tone}`}>{meta.label}</span>
                            {q.kpName ? <span className="kb-tag gray">{q.kpName}</span> : null}
                            <span className="paper-q-fold">{open ? '收起' : '查看详情'}</span>
                          </div>
                          <div className="paper-q-stem">{q.stem}</div>
                          {open && (
                            <div className="paper-q-detail">
                              {(q.options || []).length > 0 && (
                                <div className="paper-q-options">
                                  {(q.options || []).map((o: any) => (
                                    <div key={o.id}>
                                      <b>{o.id}.</b> {o.content}
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div className="paper-q-answer">
                                <b>参考答案：</b>
                                {formatAnswer(q.answer)}
                              </div>
                              {q.analysis && (
                                <div className="paper-q-analysis">
                                  <b>解析：</b>
                                  {q.analysis}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          className={`paper-pick-circle${picked ? ' on' : ''}`}
                          role="checkbox"
                          aria-checked={picked}
                          aria-label={picked ? `取消勾选第 ${no} 题` : `勾选第 ${no} 题`}
                          onClick={() => togglePickQuestion(qid)}
                        >
                          {picked ? <CheckOutlined /> : null}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="m-card paper-pick-empty">
                <p>
                  该题库暂无{QUESTION_TYPE_META[pickerType]?.label || ''}题，请切换其他题型或查看全部题目。
                </p>
              </div>
            )}
            {pickerLoadingMore ? (
              <div className="paper-list-end">
                <span className="paper-pick-loading">
                  <span className="paper-pick-spin" />
                  正在加载全部题目…（已显示 {pickerQuestions.length} / {pickerTotal} 题）
                </span>
              </div>
            ) : pickerError ? (
              <div className="paper-list-end">
                部分题目加载失败，
                <button type="button" className="paper-lib-link" onClick={() => bankId && loadPickerQuestions(bankId)}>
                  点击重试
                </button>
              </div>
            ) : pickerType === 'all' ? (
              <div className="paper-list-end">已显示全部 {pickerQuestions.length} 题 · 右侧圆框勾选后点击「组卷」</div>
            ) : (
              <div className="paper-list-end">
                已筛选{QUESTION_TYPE_META[pickerType]?.label || ''}题共 {pickerFiltered.length} 道 · 右侧圆框勾选后点击「组卷」
              </div>
            )}
          </>
        )}
      </Drawer>

      {/* 试卷库预览：完整试卷内容（只读），含题目、选项、参考答案与解析 */}
      <Drawer
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        placement="bottom"
        height="92vh"
        title={
          <div className="paper-drawer-title">
            <span>试卷预览</span>
            <small>
              {previewPaper
                ? `共 ${previewPaper.items?.length || previewPaper.questionCount || 0} 题 · ${previewPaper.totalScore} 分 · ${previewPaper.duration || 20} 分钟 · ${previewPaper.status === 'published' ? '已发布' : '待发布'}`
                : '正在加载试卷内容…'}
            </small>
          </div>
        }
        styles={{
          header: { padding: '12px 14px 8px' },
          body: { padding: '8px 14px 14px', background: '#f5f7fa' },
          footer: { padding: '10px 14px calc(10px + env(safe-area-inset-bottom, 0px))', background: '#fff' }
        }}
        footer={
          <button
            type="button"
            className="kb-pill-btn pri"
            style={{ width: '100%', height: 44, justifyContent: 'center', fontSize: 14.5 }}
            onClick={() => setPreviewOpen(false)}
          >
            关闭预览
          </button>
        }
      >
        {previewLoading && !previewPaper ? (
          <div className="m-card paper-lib-empty">正在加载试卷内容…</div>
        ) : previewPaper ? (
          <>
            <div className="paper-summary-card">
              <div className="paper-summary-line">
                <span>试卷名称</span>
                <b>{previewPaper.title}</b>
              </div>
              <div className="paper-summary-tags">
                <span className="kb-tag gray">来源题库：{previewPaper.bankTitle || '—'}</span>
                <span className="kb-tag gray">{previewPaper.items?.length || 0} 题</span>
                <span className="kb-tag gray">{previewPaper.totalScore} 分</span>
                <span className="kb-tag gray">{previewPaper.duration || 20} 分钟</span>
                <span className={`kb-tag ${previewPaper.status === 'published' ? 'mint' : 'orange'}`}>
                  {previewPaper.status === 'published' ? '已发布' : '待发布'}
                </span>
              </div>
              <div className="paper-summary-note">
                整卷顺序固定为 单选 → 多选 → 判断 → 论述；点击题目可展开查看选项、参考答案与解析。
              </div>
            </div>

            <div className="paper-toolbar">
              <div>
                <b>试卷内容</b>
                <span>共 {previewPaper.items?.length || 0} 题 · {previewPaper.totalScore} 分 · 点击题目展开详情</span>
              </div>
            </div>

            <div className="paper-q-list">
              {(previewPaper.items || []).map((q: any, idx: number) => {
                const meta = QUESTION_TYPE_META[q.type] || { label: q.type || '题目', tone: 'gray' };
                const prevType = idx > 0 ? previewPaper.items[idx - 1].type : '';
                const showGroupHd = q.type !== prevType;
                const open = previewExpandedId === q.id;
                return (
                  <Fragment key={q.id}>
                    {showGroupHd && (
                      <div className="paper-q-group-hd">
                        <b>{meta.label}题</b>
                        <span>
                          {(previewPaper.items || []).filter((x: any) => x.type === q.type).length} 题
                        </span>
                      </div>
                    )}
                    <div className={`paper-q-item${open ? ' open' : ''}`}>
                      <div className="paper-q-row">
                        <div className="paper-q-no">{q.no ?? idx + 1}</div>
                        <div
                          className="paper-q-content"
                          role="button"
                          tabIndex={0}
                          onClick={() => setPreviewExpandedId(open ? '' : q.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              setPreviewExpandedId(open ? '' : q.id);
                            }
                          }}
                        >
                          <div className="paper-q-meta">
                            <span className={`kb-tag ${meta.tone}`}>{meta.label}</span>
                            {q.difficulty && DIFFICULTY_LABEL[q.difficulty] ? (
                              <span className="kb-tag gray">{DIFFICULTY_LABEL[q.difficulty]}</span>
                            ) : null}
                            <span className="kb-tag gray">{q.score || 0} 分</span>
                            {q.wrongCount ? <span className="kb-tag red">高频错题</span> : null}
                            <span className="paper-q-fold">{open ? '收起' : '查看'}</span>
                          </div>
                          <div className="paper-q-stem">{q.stem}</div>
                          {open && (
                            <div className="paper-q-detail" onClick={(e) => e.stopPropagation()}>
                              {(q.options || []).length > 0 && (
                                <div className="paper-q-options">
                                  {(q.options || []).map((o: any) => (
                                    <div key={o.id}>
                                      <b>{o.id}.</b> {o.content}
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div className="paper-q-answer">
                                <b>参考答案：</b>
                                {formatAnswer(q.answer)}
                              </div>
                              {q.analysis && (
                                <div className="paper-q-analysis">
                                  <b>解析：</b>
                                  {q.analysis}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </Fragment>
                );
              })}
            </div>
            <div className="paper-list-end">共 {previewPaper.items?.length || 0} 题 · 试卷预览内容不可修改</div>
          </>
        ) : (
          <div className="m-card paper-lib-empty">试卷内容加载失败</div>
        )}
      </Drawer>

      {/* 发布试卷 / 调整考试时间：起始时间与截止时间，保存后学生端大厅、详情与答卷截止同步 */}
      <Drawer
        open={schedOpen && !!schedTarget}
        onClose={closeSchedule}
        placement="bottom"
        height={540}
        maskClosable={!schedSaving}
        title={
          <div className="paper-drawer-title">
            <span>{schedMode === 'publish' ? '发布试卷' : '调整考试时间'}</span>
            <small>{schedMode === 'publish' ? '设置考试开始时间与截止时间' : '修改后学生端同步更新'}</small>
          </div>
        }
        styles={{
          header: { padding: '12px 14px 8px' },
          body: { padding: '8px 14px 14px', background: '#f5f7fa' },
          footer: { padding: '10px 14px calc(10px + env(safe-area-inset-bottom, 0px))', background: '#fff' }
        }}
        footer={
          schedTarget ? (
            <div className="paper-drawer-foot">
              <button
                type="button"
                className="kb-pill-btn gray"
                style={{ flex: 1, height: 44, justifyContent: 'center', fontSize: 14 }}
                onClick={closeSchedule}
                disabled={schedSaving}
              >
                取消
              </button>
              <button
                type="button"
                className="kb-pill-btn pri"
                style={{ flex: 1.7, height: 44, justifyContent: 'center', fontSize: 14.5 }}
                onClick={submitSchedule}
                disabled={schedSaving}
              >
                {schedSaving
                  ? schedMode === 'publish'
                    ? '发布中…'
                    : '保存中…'
                  : schedMode === 'publish'
                    ? '确认发布'
                    : '保存时间'}
              </button>
            </div>
          ) : null
        }
      >
        {schedTarget ? (
          <div className="exam-sched">
            <div className="exam-sched-paper">
              <b>{schedTarget.title}</b>
              <span>
                {schedTarget.questionCount} 题 · {schedTarget.totalScore} 分 · {schedTarget.duration || 20} 分钟
              </span>
            </div>
            <p className="exam-sched-tip">
              {schedMode === 'publish'
                ? '发布后学生端立即收到考试：到达开始时间后才能开考，到达截止时间后不能再答题，未交卷的答卷将自动交卷；学员交卷后可立即看分数，标准答案与解析在截止时间到达后自动开放。'
                : '保存后学生端考试大厅、考试详情与进行中答卷的截止时间会同步更新，标准答案与解析的开放时间也随之同步。'}
            </p>
            <label className="exam-sched-field">
              <span>考试开始时间</span>
              <input
                type="datetime-local"
                value={schedStart}
                onChange={(e) => {
                  setSchedStart(e.target.value);
                  setSchedError('');
                }}
              />
            </label>
            <label className="exam-sched-field">
              <span>考试截止时间</span>
              <input
                type="datetime-local"
                value={schedEnd}
                min={schedStart || undefined}
                onChange={(e) => {
                  setSchedEnd(e.target.value);
                  setSchedError('');
                }}
              />
            </label>
            <div className="exam-sched-quick">
              <span>截止快捷设置</span>
              {[2, 24, 48, 168].map((h) => (
                <button key={h} type="button" onClick={() => applyEndAfterHours(h)} disabled={schedSaving}>
                  {h === 168 ? '7 天' : h === 48 ? '2 天' : h === 24 ? '1 天' : `${h} 小时`}
                </button>
              ))}
            </div>
            {schedError ? (
              <div className="exam-sched-error" role="alert">
                {schedError}
              </div>
            ) : null}
            <div className="exam-sched-summary">
              每场考试时长 {schedTarget.duration || 20} 分钟；答卷截止时间取「开考 + 时长」与「考试截止时间」中较早者。
            </div>
          </div>
        ) : null}
      </Drawer>

      {/* 读屏播报：调序结果 */}
      <div className="paper-sr-only" aria-live="polite">
        {liveMsg}
      </div>
    </>
  );
}
