/**
 * 移动端文档库
 *
 * 与 PC 版共用同一批接口，能力一一对应：
 *   分类目录   GET  /api/v1/catalog（只读引用自学平台课程/章节/知识点）
 *   题目列表   GET  /api/v1/ai-bank/questions（courseId/chapterId/kpId/type/difficulty/status/kw）
 *   组卷生成   POST /api/v1/doclib/documents
 *   试卷练习库 GET  /api/v1/doclib/documents、/api/v1/doclib/documents/:id、DELETE /:id
 *   题库维护   POST/PATCH/DELETE /api/v1/ai-bank/questions（仅 bank:manage）
 *
 * 差异只在信息密度：PC 是「页签 + 三栏（分类树 / 题目表格 / 组卷篮）+ 4 个弹窗 + 880 宽预览抽屉」，
 * 移动端改为「页签 chips + 分类逐级 chips（点即筛选）+ 题目卡 + 吸底组卷篮 + 底部面板（组卷 / 预览 / 导出 / 编辑）」。
 * 题目仍按 PC 口径：默认只看已上架题，未上架题不可勾选；组卷参数、默认分值、校验规则全部沿用 PC。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App as AntApp, Button, Drawer, Input } from 'antd';
import {
  DownloadOutlined,
  FileTextOutlined,
  PrinterOutlined,
  ReloadOutlined,
  SearchOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { dict, dictOptions } from '../../constants/dictionary';
import { PAPER_CSS, paperBody, fullPaperHtml, downloadFile, printPaper } from '../../utils/paper';
import { formatDateTime, formatDuration, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';
import StatusBadge from './MobileBadge';

const PAGE_SIZE = 10;
const EMPTY_OPTIONS = [
  { id: 'A', content: '' },
  { id: 'B', content: '' },
  { id: 'C', content: '' },
  { id: 'D', content: '' }
];

type Node = { courseId?: string; chapterId?: string; kpId?: string };
type Tab = 'compose' | 'docs';
type DocType = 'paper' | 'practice';

type ComposeForm = {
  title: string;
  scoreMode: 'perQuestion' | 'total';
  scorePerQuestion: number;
  totalScore: number;
  duration: number;
  includeAnswer: boolean;
};

export default function MobileDocLib() {
  const { hasPerm } = useSession();
  const canBank = hasPerm('bank:manage');
  const canPublish = hasPerm('exam:manage');
  const nav = useNavigate();
  const { message: msg, modal } = AntApp.useApp();

  const [tab, setTab] = useState<Tab>('compose');

  /* ---------- 分类目录（只读引用） ---------- */
  const [catalog, setCatalog] = useState<any[]>([]);

  /* ---------- 题目列表 ---------- */
  const [node, setNode] = useState<Node>({});
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [qType, setQType] = useState('');
  const [qDiff, setQDiff] = useState('');
  const [qStatus, setQStatus] = useState('published');
  const [kw, setKw] = useState('');
  const [kwApplied, setKwApplied] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const [sel, setSel] = useState<Record<string, any>>({});
  const selKeys = Object.keys(sel);

  /* ---------- 组卷 ---------- */
  const [basketOpen, setBasketOpen] = useState(false);
  const [composeType, setComposeType] = useState<DocType | null>(null);
  const [form, setForm] = useState<ComposeForm>({
    title: '',
    scoreMode: 'perQuestion',
    scorePerQuestion: 5,
    totalScore: 0,
    duration: 90,
    includeAnswer: true
  });
  const [composing, setComposing] = useState(false);

  /* ---------- 试卷 / 练习库 ---------- */
  const [docs, setDocs] = useState<any[]>([]);
  const [docTotal, setDocTotal] = useState(0);
  const [docPage, setDocPage] = useState(1);
  const [docType, setDocType] = useState('');
  const [docKw, setDocKw] = useState('');
  const [docKwApplied, setDocKwApplied] = useState('');
  const [docStats, setDocStats] = useState<any>({ total: 0, papers: 0, practices: 0 });
  const [docLoading, setDocLoading] = useState(false);

  /* ---------- 预览 / 导出 ---------- */
  const [preview, setPreview] = useState<any>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewAnswer, setPreviewAnswer] = useState(true);
  const [exportDoc, setExportDoc] = useState<any>(null);

  /* ---------- 题目维护（管理员） ---------- */
  const [qForm, setQForm] = useState<any>(null);
  const [qSaving, setQSaving] = useState(false);
  const [qError, setQError] = useState(false);
  const [docError, setDocError] = useState(false);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogReload, setCatalogReload] = useState(0);
  const [retryTick, setRetryTick] = useState(0);

  const loadCatalog = useCallback(() => {
    setCatalogError(false);
    endpoints
      .catalog()
      .then((r: any) => setCatalog(r.courses || []))
      .catch(() => setCatalogError(true));
  }, []);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog, catalogReload]);

  const questionQuery = useMemo(() => {
    const p = new URLSearchParams();
    if (node.courseId) p.set('courseId', node.courseId);
    if (node.chapterId) p.set('chapterId', node.chapterId);
    if (node.kpId) p.set('kpId', node.kpId);
    if (qType) p.set('type', qType);
    if (qDiff) p.set('difficulty', qDiff);
    if (qStatus) p.set('status', qStatus);
    if (kwApplied.trim()) p.set('kw', kwApplied.trim());
    p.set('page', String(page));
    p.set('pageSize', String(PAGE_SIZE));
    return p.toString();
  }, [node, qType, qDiff, qStatus, kwApplied, page]);

  const loadQuestions = useCallback(() => {
    setLoading(true);
    setQError(false);
    endpoints
      .aiBankQuestions(questionQuery)
      .then((r: any) => {
        setRows((prev) => (page > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setTotal(r.total || 0);
      })
      .catch(() => setQError(true))
      .finally(() => setLoading(false));
  }, [questionQuery, page]);

  useEffect(() => {
    loadQuestions();
  }, [loadQuestions, retryTick]);

  const docQuery = useMemo(() => {
    const p = new URLSearchParams({ page: String(docPage), pageSize: String(PAGE_SIZE) });
    if (docType) p.set('type', docType);
    if (docKwApplied.trim()) p.set('kw', docKwApplied.trim());
    return p.toString();
  }, [docPage, docType, docKwApplied]);

  const loadDocs = useCallback(() => {
    setDocLoading(true);
    setDocError(false);
    endpoints
      .documents(docQuery)
      .then((r: any) => {
        setDocs((prev) => (docPage > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setDocTotal(r.total || 0);
        if (r.stats) setDocStats(r.stats);
      })
      .catch(() => setDocError(true))
      .finally(() => setDocLoading(false));
  }, [docQuery, docPage]);

  useEffect(() => {
    if (tab === 'docs') loadDocs();
  }, [tab, loadDocs, retryTick]);

  /* ---------- 分类逐级筛选：点已选项即取消，换上级清空下级（与 PC 树联动一致） ---------- */
  const pickCourse = (id?: string) => {
    setPage(1);
    setNode((n) => (n.courseId === id || !id ? {} : { courseId: id }));
  };

  const pickChapter = (id?: string) => {
    setPage(1);
    setNode((n) => (n.chapterId === id || !id ? { courseId: n.courseId } : { courseId: n.courseId, chapterId: id }));
  };

  const pickKp = (id?: string) => {
    setPage(1);
    setNode((n) =>
      n.kpId === id || !id ? { courseId: n.courseId, chapterId: n.chapterId } : { ...n, kpId: id }
    );
  };

  const resetFilters = () => {
    setPage(1);
    setNode({});
    setQType('');
    setQDiff('');
    setQStatus('published');
    setKw('');
    setKwApplied('');
  };

  const course = catalog.find((c) => c.id === node.courseId);
  const chapters = useMemo(() => course?.chapters || [], [course]);
  const chapter = chapters.find((c: any) => c.id === node.chapterId);
  const kps = useMemo(() => chapter?.kps || [], [chapter]);
  const scopeText = [course?.name, chapter?.name, kps.find((k: any) => k.id === node.kpId)?.name]
    .filter(Boolean)
    .join(' / ');

  const activeFilterCount = (qType ? 1 : 0) + (qDiff ? 1 : 0) + (qStatus && qStatus !== 'published' ? 1 : 0);

  /* ---------- 组卷篮 ---------- */
  const toggleSel = (r: any) => {
    setSel((prev) => {
      const n = { ...prev };
      if (n[r.id]) delete n[r.id];
      else n[r.id] = r;
      return n;
    });
  };

  const openCompose = (t: DocType) => {
    if (!selKeys.length) {
      msg.warning('请先勾选题目');
      return;
    }
    const courseName = course?.name || '综合';
    setForm({
      title: `${courseName}${t === 'paper' ? '试卷' : '练习'} ${new Date().toLocaleDateString('zh-CN')}`,
      scoreMode: 'perQuestion',
      scorePerQuestion: t === 'paper' ? 5 : 2,
      totalScore: t === 'paper' ? selKeys.length * 5 : selKeys.length * 2,
      duration: t === 'paper' ? 90 : 0,
      includeAnswer: t === 'paper'
    });
    setBasketOpen(false);
    setComposeType(t);
  };

  const previewScore =
    form.scoreMode === 'total'
      ? Number(form.totalScore) || 0
      : Math.round(selKeys.length * (Number(form.scorePerQuestion) || 0) * 10) / 10;

  const createDoc = async () => {
    if (!form.title.trim()) return msg.warning('请填写名称');
    setComposing(true);
    try {
      const d: any = await endpoints.createDocument({
        title: form.title.trim(),
        type: composeType,
        questionIds: selKeys,
        scoreMode: form.scoreMode,
        scorePerQuestion: form.scorePerQuestion,
        totalScore: form.totalScore,
        duration: form.duration,
        includeAnswer: form.includeAnswer
      });
      setComposeType(null);
      setSel({});
      msg.success(`${d.type === 'paper' ? '试卷' : '练习'}已生成：${d.questionCount} 题 / ${d.totalScore} 分`);
      setPreview(d);
      setPreviewAnswer(!!d.includeAnswer);
      setPreviewOpen(true);
      setDocPage(1);
      setTab('docs');
    } catch {
      /* 请求层已统一提示 */
    } finally {
      setComposing(false);
    }
  };

  /* ---------- 预览 / 导出 ---------- */
  const openDoc = async (d: any) => {
    try {
      const full: any = await endpoints.document(d.id);
      setPreview(full);
      setPreviewAnswer(!!full.includeAnswer);
      setPreviewOpen(true);
    } catch {
      /* ignore */
    }
  };

  const exportFile = async (d: any, kind: 'html' | 'word') => {
    setExportDoc(null);
    try {
      const full: any = await endpoints.document(d.id);
      const ans = !!full.includeAnswer;
      const ok =
        kind === 'html'
          ? await downloadFile(`${full.title}.html`, fullPaperHtml(full, ans), 'text/html;charset=utf-8')
          : await downloadFile(`${full.title}.doc`, fullPaperHtml(full, ans), 'application/msword;charset=utf-8');
      if (ok) msg.success(`已导出 ${kind === 'html' ? 'HTML' : 'Word'}`);
      else msg.warning('当前环境无法直接保存文件');
    } catch {
      /* ignore */
    }
  };

  const removeDoc = (d: any) => {
    modal.confirm({
      title: '删除确认',
      content: `确定删除「${d.title}」？删除后不可恢复，已导出的文件不受影响。`,
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        await endpoints.deleteDocument(d.id);
        msg.success('已删除');
        setDocPage(1);
        loadDocs();
      }
    });
  };

  /* ---------- 题目维护（与 PC 同一套字段与校验） ---------- */
  const chapterOptions = useMemo(
    () =>
      catalog.flatMap((c) =>
        (c.chapters || []).map((ch: any) => ({
          value: ch.id,
          label: `${c.name} / ${ch.name}`,
          courseId: c.id,
          kps: ch.kps || []
        }))
      ),
    [catalog]
  );

  const openCreateQ = () =>
    setQForm({
      mode: 'create',
      data: {
        chapterId: node.chapterId,
        type: 'single',
        stem: '',
        options: EMPTY_OPTIONS.map((o) => ({ ...o })),
        answer: 'A',
        difficulty: 'medium',
        score: 5,
        analysis: '',
        kp: []
      }
    });

  const openEditQ = (r: any) =>
    setQForm({
      mode: 'edit',
      data: {
        id: r.id,
        chapterId: r.chapterId,
        type: r.type,
        stem: r.stem,
        options: (r.options && r.options.length ? r.options : EMPTY_OPTIONS).map((o: any) => ({ ...o })),
        answer: r.type === 'blank' ? String((r.answer && r.answer[0] && r.answer[0][0]) || '') : r.answer,
        difficulty: r.difficulty,
        score: r.score,
        analysis: r.analysis,
        kp: r.kp || r.kpIds || [],
        status: r.status
      }
    });

  const patchQ = (p: any) => setQForm((m: any) => (m ? { ...m, data: { ...m.data, ...p } } : m));

  const kpOptionsFor = (chapterId?: string) =>
    (chapterOptions.find((c) => c.value === chapterId)?.kps || []).map((k: any) => ({ value: k.id, label: k.name }));

  const saveQ = async () => {
    if (!qForm) return;
    const d = qForm.data;
    if (!d.chapterId) return msg.warning('请选择章节');
    if (!String(d.stem || '').trim()) return msg.warning('请填写题干');
    const payload: any = {
      chapterId: d.chapterId,
      type: d.type,
      stem: String(d.stem).trim(),
      difficulty: d.difficulty,
      score: d.score,
      analysis: d.analysis,
      kp: d.kp
    };
    if (d.type === 'single') {
      payload.options = (d.options || []).filter((o: any) => String(o.content || '').trim());
      payload.answer = d.answer;
    } else if (d.type === 'judge') payload.answer = d.answer;
    else if (d.type === 'blank') payload.answer = [[String(d.answer || '').trim()]];
    else payload.answer = null;
    setQSaving(true);
    try {
      if (qForm.mode === 'create') await endpoints.createQuestion(payload);
      else await endpoints.updateQuestion(d.id, payload);
      msg.success('题目已保存');
      setQForm(null);
      setPage(1);
      loadQuestions();
      loadCatalog();
    } catch {
      /* 请求层已提示 */
    } finally {
      setQSaving(false);
    }
  };

  const removeQ = (r: any) => {
    modal.confirm({
      title: '删除题目',
      content: `确定删除「${String(r.stem || '').slice(0, 24)}…」？已生成的试卷不受影响（保留当时快照）。`,
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        await endpoints.deleteQuestion(r.id);
        msg.success('已删除');
        setSel((prev) => {
          const n = { ...prev };
          delete n[r.id];
          return n;
        });
        setPage(1);
        loadQuestions();
        loadCatalog();
      }
    });
  };

  /* ---------- 渲染 ---------- */
  const renderCompose = () => (
    <div className="m-dl-page">
      {/* 分类逐级 chips：PC 三栏里的分类树，移动端改为「学科 → 章节 → 知识点」逐级点选 */}
      <div className="m-card m-dl-cat">
        <div className="m-card-title">
          分类浏览
          <span className="m-sub">点分类即筛选，再点取消</span>
        </div>

        <div className="m-dl-cat-row">
          <span className="lb">学科</span>
          <div className="m-dl-cat-chips scroll">
            <button type="button" className={`m-chip${!node.courseId ? ' on' : ''}`} onClick={() => pickCourse()}>
              全部
            </button>
            {catalog.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`m-chip${node.courseId === c.id ? ' on' : ''}`}
                onClick={() => pickCourse(c.id)}
              >
                {c.name} {c.questionCount || 0}
              </button>
            ))}
          </div>
        </div>

        {node.courseId && (
          <div className="m-dl-cat-row">
            <span className="lb">章节</span>
            <div className="m-dl-cat-chips scroll">
              <button
                type="button"
                className={`m-chip${!node.chapterId ? ' on' : ''}`}
                onClick={() => pickChapter()}
              >
                全部
              </button>
              {chapters.map((ch: any) => (
                <button
                  key={ch.id}
                  type="button"
                  className={`m-chip${node.chapterId === ch.id ? ' on' : ''}`}
                  onClick={() => pickChapter(ch.id)}
                >
                  {ch.name} {ch.questionCount || 0}
                </button>
              ))}
            </div>
          </div>
        )}

        {node.chapterId && kps.length > 0 && (
          <div className="m-dl-cat-row">
            <span className="lb">知识点</span>
            <div className="m-dl-cat-chips scroll">
              <button type="button" className={`m-chip${!node.kpId ? ' on' : ''}`} onClick={() => pickKp()}>
                全部
              </button>
              {kps.map((k: any) => (
                <button
                  key={k.id}
                  type="button"
                  className={`m-chip${node.kpId === k.id ? ' on' : ''}`}
                  onClick={() => pickKp(k.id)}
                >
                  {k.name} {k.questionCount || 0}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="m-hint m-dl-scope">
          当前范围：{scopeText || '全部题目'} · 共 {total} 题
        </div>
      </div>

      <div className="m-ai-bar">
        <Input
          allowClear
          prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
          placeholder="题干 / 解析关键词"
          className="m-mg-search m-ai-search"
          value={kw}
          onChange={(e) => setKw(e.target.value)}
          onPressEnter={() => {
            setPage(1);
            setKwApplied(kw);
          }}
        />
        <Button
          className="m-ai-filter-btn"
          onClick={() => {
            setPage(1);
            setKwApplied(kw);
          }}
        >
          <SearchOutlined /> 搜索
        </Button>
      </div>

      <div className="m-chips m-mg-sub-chips">
        {([
          ['', '全部'],
          ['published', '已上架'],
          ['offline', '已下架'],
          ['archived', '已归档']
        ] as [string, string][]).map(([k, label]) => (
          <button
            key={k || 'all'}
            type="button"
            className={`m-chip${qStatus === k ? ' on' : ''}`}
            onClick={() => {
              setPage(1);
              setQStatus(k);
            }}
          >
            {label}
          </button>
        ))}
        <button type="button" className="m-chip m-dl-filter-chip" onClick={() => setFilterOpen(true)}>
          题型/难度{activeFilterCount ? ` ${activeFilterCount}` : ''}
        </button>
      </div>

      {canBank && (
        <button type="button" className="m-mg-link" onClick={openCreateQ}>
          + 新增题目（管理员）
        </button>
      )}

      {catalogError && (
        <PageError
          compact
          title="分类目录加载失败"
          description="章节与知识点筛选暂不可用，重试可恢复"
          onRetry={() => setCatalogReload((k) => k + 1)}
          style={{ marginBottom: 10 }}
        />
      )}

      {loading && rows.length === 0 && <PageLoading tip="正在加载题目…" minHeight={220} />}

      {qError && rows.length === 0 && (
        <PageError
          title="题目列表加载失败"
          description="请检查网络后重试，当前筛选条件不会丢失"
          onRetry={() => setRetryTick((k) => k + 1)}
          style={{ marginBottom: 0 }}
        />
      )}

      {!loading && !qError && rows.length === 0 && (
        <PageEmpty description="当前分类下没有题目，可在 AI 题库入库或调整筛选条件" />
      )}

      {rows.map((r: any) => {
        const picked = !!sel[r.id];
        const selectable = r.status === 'published';
        const open = !!expanded[r.id];
        return (
          <article className={`m-mg-card m-dl-card${picked ? ' picked' : ''}`} key={r.id}>
            <div className="m-ai-tags">
              <StatusBadge kind="questionType" value={r.type} />
              <StatusBadge kind="difficulty" value={r.difficulty} />
              <StatusBadge kind="questionStatus" value={r.status} />
              <span className="m-ai-time">{formatScore(r.score)} 分</span>
            </div>
            <p
              className={`m-ai-stem${open ? ' open' : ''}`}
              onClick={() => setExpanded((p) => ({ ...p, [r.id]: !p[r.id] }))}
            >
              {r.stem}
            </p>
            <div className="m-ai-meta">
              {[r.chapterName, ...(r.kpNames || []).slice(0, 2)].filter(Boolean).join(' · ') || '未分类'}
            </div>

            <div className="m-mg-acts">
              <button
                type="button"
                className={`m-mg-act${picked ? ' danger' : ' primary'}`}
                disabled={!selectable}
                onClick={() => toggleSel(r)}
              >
                {!selectable ? '不可组卷' : picked ? '移出组卷篮' : '加入组卷篮'}
              </button>
              {canBank && (
                <>
                  <button type="button" className="m-mg-act" onClick={() => openEditQ(r)}>
                    编辑
                  </button>
                  <button type="button" className="m-mg-act" onClick={() => removeQ(r)}>
                    删除
                  </button>
                </>
              )}
            </div>
          </article>
        );
      })}

      {rows.length > 0 && rows.length < total && (
        <div className="m-sc-more">
          <Button block loading={loading} onClick={() => setPage(page + 1)}>
            加载更多（{rows.length}/{total}）
          </Button>
        </div>
      )}

      {/* 吸底组卷篮：PC 右栏的等价入口，随时可见已选数量与预计总分 */}
      {selKeys.length > 0 && (
        <div className="m-dl-bar">
          <div className="m-dl-bar-info">
            <b>{selKeys.length}</b> 题 · 预计 {selKeys.length * 5} 分
            <span>已勾选题目可生成试卷或练习</span>
          </div>
          <button type="button" className="m-gr-submit" onClick={() => setBasketOpen(true)}>
            组卷篮
          </button>
        </div>
      )}
    </div>
  );

  const renderDocs = () => (
    <div className="m-dl-page-plain">
      <div className="m-sc-stats m-dl-stats">
        <div className="m-sc-stat">
          <span>文档总数</span>
          <b>{docStats.total || 0}</b>
        </div>
        <div className="m-sc-stat">
          <span>试卷</span>
          <b>{docStats.papers || 0}</b>
        </div>
        <div className="m-sc-stat">
          <span>练习</span>
          <b>{docStats.practices || 0}</b>
        </div>
      </div>

      <div className="m-ai-bar">
        <Input
          allowClear
          prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
          placeholder="名称关键词"
          className="m-mg-search m-ai-search"
          value={docKw}
          onChange={(e) => setDocKw(e.target.value)}
          onPressEnter={() => {
            setDocPage(1);
            setDocKwApplied(docKw);
          }}
        />
        <Button
          className="m-ai-filter-btn"
          onClick={() => {
            setDocPage(1);
            setDocKwApplied(docKw);
          }}
        >
          <SearchOutlined /> 搜索
        </Button>
      </div>

      <div className="m-chips m-mg-sub-chips">
        {([
          ['', '全部'],
          ['paper', '试卷'],
          ['practice', '练习']
        ] as [string, string][]).map(([k, label]) => (
          <button
            key={k || 'all'}
            type="button"
            className={`m-chip${docType === k ? ' on' : ''}`}
            onClick={() => {
              setDocPage(1);
              setDocType(k);
            }}
          >
            {label}
          </button>
        ))}
        <span className="m-hint m-mg-count">共 {docTotal} 份</span>
      </div>

      {docLoading && docs.length === 0 && <PageLoading tip="正在加载文档…" minHeight={200} />}
      {docError && docs.length === 0 && (
        <PageError
          title="试卷与练习加载失败"
          description="请检查网络后重试"
          onRetry={() => setRetryTick((k) => k + 1)}
          style={{ marginBottom: 0 }}
        />
      )}
      {!docLoading && !docError && docs.length === 0 && (
        <PageEmpty description="还没有生成任何试卷或练习，去「选题组卷」勾题生成" />
      )}

      {docs.map((d: any) => (
        <article className="m-mg-card" key={d.id}>
          <div className="m-mg-top">
            <b>{d.title}</b>
          </div>
          <div className="m-mg-sub">
            {d.courseName || '-'} · {d.createdByName || '-'} · {formatDateTime(d.createdAt)}
          </div>
          <div className="m-mg-metrics">
            <span>
              题量 <b>{d.questionCount ?? 0}</b>
            </span>
            <span>
              总分 <b>{formatScore(d.totalScore)}</b>
            </span>
            <span>
              时长 <b>{d.duration ? formatDuration(d.duration) : '不限'}</b>
            </span>
          </div>
          <div className="m-mg-tags">
            {d.type === 'paper' ? <span className="m-badge pri">试卷</span> : <span className="m-badge gold">练习</span>}
            {d.type === 'paper' ? (
              <StatusBadge kind="reviewStatus" value={d.reviewStatus} />
            ) : (
              <span className="m-badge">无需审核</span>
            )}
            {d.type === 'paper' &&
              (d.examStatus === 'published' ? (
                <span className="m-badge ok">已发布</span>
              ) : d.examStatus === 'archived' ? (
                <span className="m-badge warn">已下架</span>
              ) : (
                <span className="m-badge">未发布</span>
              ))}
          </div>
          <div className="m-mg-acts">
            <button type="button" className="m-mg-act" onClick={() => openDoc(d)}>
              预览
            </button>
            <button type="button" className="m-mg-act" onClick={() => setExportDoc(d)}>
              <DownloadOutlined /> 导出
            </button>
            {d.type === 'paper' && d.examStatus !== 'published' && canPublish && (
              <button type="button" className="m-mg-act primary" onClick={() => nav('/publish')}>
                去发布
              </button>
            )}
            <button type="button" className="m-mg-act danger" onClick={() => removeDoc(d)}>
              删除
            </button>
          </div>
        </article>
      ))}

      {docs.length > 0 && docs.length < docTotal && (
        <div className="m-sc-more">
          <Button block loading={docLoading} onClick={() => setDocPage(docPage + 1)}>
            加载更多（{docs.length}/{docTotal}）
          </Button>
        </div>
      )}

      {canPublish && (
        <button type="button" className="m-mg-link" onClick={() => nav('/publish')}>
          生成好的试卷去「考试发布」审核上线 →
        </button>
      )}
    </div>
  );

  return (
    <div className="m-dl-wrap">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>文档库</h2>
          <span>选题组卷、生成试卷与练习，并导出 HTML / Word</span>
        </div>
        <button
          type="button"
          className="m-sc-refresh"
          aria-label="刷新"
          onClick={() => {
            if (tab === 'docs') {
              setDocPage(1);
              loadDocs();
            } else {
              setPage(1);
              loadQuestions();
              loadCatalog();
            }
          }}
          disabled={loading || docLoading}
        >
          <ReloadOutlined spin={loading || docLoading} />
        </button>
      </div>

      <div className="m-chips m-dl-tabs">
        {([
          ['compose', '选题组卷'],
          ['docs', '试卷 / 练习库']
        ] as [Tab, string][]).map(([k, label]) => (
          <button
            key={k}
            type="button"
            className={`m-chip${tab === k ? ' on' : ''}`}
            onClick={() => {
              setTab(k);
              /* 切到文档库时把页码归 1，具体拉取交给 loadDocs 的 effect，避免重复请求 */
              if (k === 'docs') setDocPage(1);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'compose' ? renderCompose() : renderDocs()}

      {/* 题型 / 难度：PC 的两个下拉收进抽屉，避免检索条上堆 4 个控件 */}
      <Drawer
        title="按题型与难度筛选"
        placement="bottom"
        height="auto"
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 18px' } }}
        destroyOnClose
      >
        <div className="m-dl-filter">
          <div className="m-card-title">题型</div>
          <div className="m-dl-cat-chips">
            <button
              type="button"
              className={`m-chip${!qType ? ' on' : ''}`}
              onClick={() => {
                setPage(1);
                setQType('');
              }}
            >
              全部
            </button>
            {dictOptions('questionType').map((o) => (
              <button
                key={o.value}
                type="button"
                className={`m-chip${qType === o.value ? ' on' : ''}`}
                onClick={() => {
                  setPage(1);
                  setQType(qType === o.value ? '' : o.value);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="m-card-title" style={{ marginTop: 14 }}>
            难度
          </div>
          <div className="m-dl-cat-chips">
            <button
              type="button"
              className={`m-chip${!qDiff ? ' on' : ''}`}
              onClick={() => {
                setPage(1);
                setQDiff('');
              }}
            >
              全部
            </button>
            {dictOptions('difficulty').map((o) => (
              <button
                key={o.value}
                type="button"
                className={`m-chip${qDiff === o.value ? ' on' : ''}`}
                onClick={() => {
                  setPage(1);
                  setQDiff(qDiff === o.value ? '' : o.value);
                }}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
        <div className="m-ai-form-acts">
          <button type="button" className="m-mg-act" onClick={resetFilters}>
            清空全部条件
          </button>
          <button type="button" className="m-gr-submit" onClick={() => setFilterOpen(false)}>
            查看 {total} 题
          </button>
        </div>
      </Drawer>

      {/* 组卷篮：PC 右栏的完整等价物（逐条可移出、清空、生成试卷 / 练习） */}
      <Drawer
        title={`组卷篮（${selKeys.length} 题）`}
        placement="bottom"
        height="76%"
        open={basketOpen}
        onClose={() => setBasketOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '6px 14px 20px' } }}
        destroyOnClose
      >
        <div className="m-dl-basket">
          <div className="m-dl-basket-sum">
            <span>
              已选 <b>{selKeys.length}</b> 题
            </span>
            <span>
              预计总分 <b>{selKeys.length * 5}</b> 分
            </span>
            <button
              type="button"
              className="m-dl-basket-clear"
              onClick={() => {
                setSel({});
                setBasketOpen(false);
              }}
            >
              清空
            </button>
          </div>

          {selKeys.map((k) => {
            const r = sel[k];
            return (
              <div className="m-dl-basket-item" key={k}>
                <span className="m-badge pri">{dict('questionType', r?.type).label}</span>
                <span className="t">{r?.stem}</span>
                <button
                  type="button"
                  className="x"
                  aria-label="移出"
                  onClick={() =>
                    setSel((prev) => {
                      const n = { ...prev };
                      delete n[k];
                      return n;
                    })
                  }
                >
                  ×
                </button>
              </div>
            );
          })}

          <div className="m-dl-basket-foot">
            <button type="button" className="m-gr-submit" onClick={() => openCompose('paper')}>
              生成试卷
            </button>
            <button type="button" className="m-mg-act" onClick={() => openCompose('practice')}>
              生成练习
            </button>
          </div>
          <div className="m-hint" style={{ marginTop: 8 }}>
            试卷默认每题 5 分 / 90 分钟，练习每题 2 分；生成前可在下一步调整名称、时长与分值。
          </div>
        </div>
      </Drawer>

      {/* 组卷参数：PC 弹窗的等价表单 */}
      <Drawer
        title={composeType === 'paper' ? '生成试卷' : '生成练习'}
        placement="bottom"
        height="auto"
        open={!!composeType}
        onClose={() => setComposeType(null)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 18px' } }}
        destroyOnClose
      >
        <div className="m-ai-form">
          <label>
            <span>名称</span>
            <Input
              maxLength={60}
              showCount
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
              placeholder="请输入试卷 / 练习名称"
            />
          </label>

          <div className="m-pb-two">
            <label>
              <span>题量</span>
              <input className="m-pb-num" value={`${selKeys.length} 题`} readOnly />
            </label>
            <label>
              <span>{composeType === 'paper' ? '建议时长（分钟）' : '预计时长（分钟，可空）'}</span>
              <input
                type="number"
                className="m-pb-num"
                inputMode="numeric"
                min={0}
                max={300}
                value={form.duration}
                onChange={(e) => setForm({ ...form, duration: Number(e.target.value) || 0 })}
              />
            </label>
          </div>

          <div>
            <span className="m-dl-lb">分值配置</span>
            <div className="m-pb-types">
              <button
                type="button"
                className={`m-chip${form.scoreMode === 'perQuestion' ? ' on' : ''}`}
                onClick={() => setForm({ ...form, scoreMode: 'perQuestion' })}
              >
                统一每题分值
              </button>
              <button
                type="button"
                className={`m-chip${form.scoreMode === 'total' ? ' on' : ''}`}
                onClick={() => setForm({ ...form, scoreMode: 'total' })}
              >
                指定总分平均分配
              </button>
            </div>
          </div>

          {form.scoreMode === 'perQuestion' ? (
            <label>
              <span>每题分值</span>
              <div className="m-dl-inline">
                <input
                  type="number"
                  className="m-pb-num"
                  inputMode="decimal"
                  min={0.5}
                  max={100}
                  step={0.5}
                  value={form.scorePerQuestion}
                  onChange={(e) => setForm({ ...form, scorePerQuestion: Number(e.target.value) || 0 })}
                />
                <em>分 · 合计 {previewScore} 分</em>
              </div>
            </label>
          ) : (
            <label>
              <span>总分</span>
              <div className="m-dl-inline">
                <input
                  type="number"
                  className="m-pb-num"
                  inputMode="numeric"
                  min={1}
                  max={1000}
                  value={form.totalScore}
                  onChange={(e) => setForm({ ...form, totalScore: Number(e.target.value) || 0 })}
                />
                <em>分 · 平均每题约 {Math.round((previewScore / Math.max(1, selKeys.length)) * 10) / 10} 分</em>
              </div>
            </label>
          )}

          <button
            type="button"
            className={`m-pb-sw${form.includeAnswer ? ' on' : ''}`}
            onClick={() => setForm({ ...form, includeAnswer: !form.includeAnswer })}
          >
            <i />
            导出时附带参考答案与解析
          </button>

          <div className="m-hint">题目按题型（单选 → 多选 → 判断 → 填空 → 简答）自动排序，生成后可在预览中导出。</div>
        </div>

        <div className="m-ai-form-acts">
          <button type="button" className="m-mg-act" onClick={() => setComposeType(null)}>
            取消
          </button>
          <button type="button" className="m-gr-submit" disabled={composing} onClick={createDoc}>
            {composing ? '生成中…' : '生成并预览'}
          </button>
        </div>
      </Drawer>

      {/* 文档预览：复用 PC 的 PAPER_CSS + paperBody；底部提供显示答案与导出 */}
      <Drawer
        title={preview?.title || '文档预览'}
        placement="bottom"
        height="96%"
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: 0 } }}
        destroyOnClose
      >
        <style>{PAPER_CSS}</style>
        <div className="m-dl-preview">
          <div className="m-pb-paper">
            {preview && <div className="yj-paper" dangerouslySetInnerHTML={{ __html: paperBody(preview, previewAnswer) }} />}
          </div>
        </div>
        {preview && (
          <div className="m-dl-preview-foot">
            <button
              type="button"
              className={`m-pb-sw${previewAnswer ? ' on' : ''}`}
              onClick={() => setPreviewAnswer((v) => !v)}
            >
              <i />
              显示答案
            </button>
            <button type="button" className="m-mg-act" onClick={() => exportFile(preview, 'html')}>
              <FileTextOutlined /> HTML
            </button>
            <button type="button" className="m-mg-act" onClick={() => exportFile(preview, 'word')}>
              <DownloadOutlined /> Word
            </button>
            <button
              type="button"
              className="m-mg-act"
              onClick={async () => {
                const ok = await printPaper(preview, previewAnswer);
                if (!ok) msg.warning('当前环境不支持直接打印，请改用导出 HTML / Word');
              }}
            >
              <PrinterOutlined /> 打印
            </button>
          </div>
        )}
      </Drawer>

      {/* 导出方式：PC 是下拉菜单，移动端用底部面板（点击更准） */}
      <Drawer
        title="导出文档"
        placement="bottom"
        height="auto"
        open={!!exportDoc}
        onClose={() => setExportDoc(null)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 18px' } }}
        destroyOnClose
      >
        {exportDoc && (
          <>
            <p className="m-pb-docbrief">
              {exportDoc.title}（{exportDoc.questionCount} 题 / {formatScore(exportDoc.totalScore)} 分）
            </p>
            <div className="m-ai-form">
              <button type="button" className="m-mg-act" onClick={() => exportFile(exportDoc, 'html')}>
                导出 HTML（可用浏览器打开 / 打印）
              </button>
              <button type="button" className="m-mg-act" onClick={() => exportFile(exportDoc, 'word')}>
                导出 Word（.doc，可用 WPS / Office 编辑）
              </button>
            </div>
            <div className="m-hint" style={{ marginTop: 8 }}>
              文件名取文档名称；导出内容包含答案与解析与否由文档生成时的设置决定。
            </div>
          </>
        )}
      </Drawer>

      {/* 题目编辑：PC 720 宽弹窗的等价表单（管理员） */}
      <Drawer
        title={qForm?.mode === 'create' ? '新增题目' : '编辑题目'}
        placement="bottom"
        height="94%"
        open={!!qForm}
        onClose={() => setQForm(null)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 20px' } }}
        destroyOnClose
      >
        {qForm && (
          <>
            <div className="m-ai-form">
              <label>
                <span>章节</span>
                <MobileSelectSheet
                  searchable
                  placeholder="选择章节"
                  title="选择章节"
                  ariaLabel="选择章节"
                  value={qForm.data.chapterId}
                  options={chapterOptions.map((c) => ({ value: c.value, label: c.label }))}
                  onChange={(v) => patchQ({ chapterId: v, kp: [] })}
                />
              </label>
              <div className="m-pb-two">
                <label>
                  <span>题型</span>
                  <MobileSelectSheet
                    placeholder="选择题型"
                    title="题型"
                    ariaLabel="题型"
                    value={qForm.data.type}
                    options={dictOptions('questionType')
                      .filter((o) => o.value !== 'multiple')
                      .map((o) => ({ value: o.value, label: o.label }))}
                    onChange={(v) =>
                      patchQ({
                        type: v,
                        answer: v === 'judge' ? 'T' : v === 'blank' ? '' : v === 'single' ? 'A' : null
                      })
                    }
                  />
                </label>
                <label>
                  <span>难度</span>
                  <MobileSelectSheet
                    placeholder="选择难度"
                    title="难度"
                    ariaLabel="难度"
                    value={qForm.data.difficulty}
                    options={dictOptions('difficulty').map((o) => ({ value: o.value, label: o.label }))}
                    onChange={(v) => patchQ({ difficulty: v })}
                  />
                </label>
              </div>
              <label>
                <span>分值</span>
                <input
                  type="number"
                  className="m-pb-num"
                  inputMode="decimal"
                  min={0.5}
                  max={100}
                  step={0.5}
                  value={qForm.data.score}
                  onChange={(e) => patchQ({ score: Number(e.target.value) || 0 })}
                />
              </label>
              <label>
                <span>题干</span>
                <Input.TextArea
                  rows={3}
                  value={qForm.data.stem}
                  onChange={(e) => patchQ({ stem: e.target.value })}
                  placeholder="请输入题干"
                />
              </label>

              {qForm.data.type === 'single' && (
                <>
                  {(qForm.data.options || []).map((o: any, i: number) => (
                    <label key={o.id}>
                      <span>选项 {o.id}</span>
                      <Input
                        value={o.content}
                        placeholder={`选项 ${o.id}`}
                        onChange={(e) => {
                          const opts = [...qForm.data.options];
                          opts[i] = { ...opts[i], content: e.target.value };
                          patchQ({ options: opts });
                        }}
                      />
                    </label>
                  ))}
                  <label>
                    <span>正确答案</span>
                    <div className="m-dl-cat-chips">
                      {(qForm.data.options || []).map((o: any) => (
                        <button
                          key={o.id}
                          type="button"
                          className={`m-chip${qForm.data.answer === o.id ? ' on' : ''}`}
                          onClick={() => patchQ({ answer: o.id })}
                        >
                          {o.id}
                        </button>
                      ))}
                    </div>
                  </label>
                </>
              )}

              {qForm.data.type === 'judge' && (
                <label>
                  <span>正确答案</span>
                  <div className="m-dl-cat-chips">
                    {[
                      ['T', '正确'],
                      ['F', '错误']
                    ].map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        className={`m-chip${qForm.data.answer === v ? ' on' : ''}`}
                        onClick={() => patchQ({ answer: v })}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </label>
              )}

              {qForm.data.type === 'blank' && (
                <label>
                  <span>填空答案</span>
                  <Input
                    value={qForm.data.answer}
                    onChange={(e) => patchQ({ answer: e.target.value })}
                    placeholder="多个空用 / 分隔（当前按单空入库）"
                  />
                </label>
              )}

              <label>
                <span>知识点</span>
                <MobileSelectSheet
                  multiple
                  value={qForm.data.kp || []}
                  onChange={(v) => patchQ({ kp: v })}
                  placeholder={qForm.data.chapterId ? '选择知识点（可多选）' : '请先选择章节'}
                  title="选择知识点"
                  ariaLabel="知识点（可多选）"
                  options={kpOptionsFor(qForm.data.chapterId)}
                  disabled={!qForm.data.chapterId}
                />
              </label>

              <label>
                <span>解析（可选）</span>
                <Input.TextArea
                  rows={3}
                  value={qForm.data.analysis}
                  onChange={(e) => patchQ({ analysis: e.target.value })}
                />
              </label>
            </div>

            <div className="m-ai-form-acts">
              <button type="button" className="m-mg-act" onClick={() => setQForm(null)}>
                取消
              </button>
              <button type="button" className="m-gr-submit" disabled={qSaving} onClick={saveQ}>
                {qSaving ? '保存中…' : '保存'}
              </button>
            </div>
          </>
        )}
      </Drawer>
    </div>
  );
}
