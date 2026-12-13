/**
 * 移动端考试发布
 *
 * 与 PC 版共用同一批接口，能力一一对应：
 *   文档审核   /api/v1/publish/documents?reviewStatus=&kw=
 *   审核动作   POST /api/v1/publish/documents/:id/review   （通过 / 驳回，驳回必填原因）
 *   发布考试   POST /api/v1/publish/documents/:id/publish  （按文档快照生成试卷与考试）
 *   已发布管理 /api/v1/publish/exams、/api/v1/exams/:id/status、DELETE /api/v1/exams/:id（仅管理员）
 *
 * 差异只在信息密度：PC 是「步骤条 + 双页签 + 多栏表格 + 两个弹窗 + 780 宽预览抽屉」，
 * 移动端改为「页签 chips + 4 格统计 + 卡片列表 + 底部面板（预览 / 审核 / 发布表单）」。
 * 时间选择改用原生 datetime-local，手机上直接调系统时间选择器，比 antd DatePicker 更好点。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { App as AntApp, Button, Drawer, Input } from 'antd';
import {
  BarChartOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  EyeOutlined,
  ReloadOutlined,
  RocketOutlined,
  SearchOutlined
} from '@ant-design/icons';
import dayjs from 'dayjs';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { dictOptions } from '../../constants/dictionary';
import { PAPER_CSS, paperBody } from '../../utils/paper';
import {
  formatDateTime,
  formatDateTimeRange,
  formatDuration,
  formatScore
} from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import StatusBadge from './MobileBadge';

const PAGE_SIZE = 10;
const DT_FMT = 'YYYY-MM-DDTHH:mm';

type Form = {
  title: string;
  type: string;
  duration: number;
  passRate: number;
  startLocal: string;
  endLocal: string;
  allowBacktrack: boolean;
  shuffleQuestion: boolean;
  shuffleOption: boolean;
  remark: string;
};

/** 发布状态：PC 用「文档审核状态 + 关联考试状态」两个字段推导，移动端保持同一套推导顺序 */
function publishState(d: any): { label: string; tone: string } {
  if (d.examStatus === 'published') return { label: '已发布', tone: 'ok' };
  if (d.examStatus === 'archived') return { label: '已下架', tone: 'warn' };
  if (d.reviewStatus === 'approved') return { label: '待发布', tone: 'pri' };
  return { label: '未发布', tone: '' };
}

export default function MobilePublish() {
  const { hasPerm } = useSession();
  const isAdmin = hasPerm('bank:manage');
  const nav = useNavigate();
  const { message: msg, modal } = AntApp.useApp();

  const [tab, setTab] = useState<'review' | 'exams'>('review');
  const [loading, setLoading] = useState(false);

  /* ---------- 文档审核 ---------- */
  const [docs, setDocs] = useState<any[]>([]);
  const [docTotal, setDocTotal] = useState(0);
  const [docPage, setDocPage] = useState(1);
  const [docStats, setDocStats] = useState<any>({});
  const [reviewFilter, setReviewFilter] = useState('');
  const [docKw, setDocKw] = useState('');
  const [docApplied, setDocApplied] = useState('');

  /* ---------- 已发布考试 ---------- */
  const [exams, setExams] = useState<any[]>([]);
  const [examTotal, setExamTotal] = useState(0);
  const [examPage, setExamPage] = useState(1);
  const [examStats, setExamStats] = useState<any>({});
  const [examStatus, setExamStatus] = useState('');
  const [examKw, setExamKw] = useState('');
  const [examApplied, setExamApplied] = useState('');

  /* ---------- 面板 ---------- */
  const [preview, setPreview] = useState<any>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [review, setReview] = useState<{ doc: any; action: 'approve' | 'reject' } | null>(null);
  const [note, setNote] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const [pub, setPub] = useState<any>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [publishing, setPublishing] = useState(false);

  const docQuery = useMemo(() => {
    const p = new URLSearchParams({ page: String(docPage), pageSize: String(PAGE_SIZE) });
    if (reviewFilter) p.set('reviewStatus', reviewFilter);
    if (docApplied.trim()) p.set('kw', docApplied.trim());
    return p.toString();
  }, [docPage, reviewFilter, docApplied]);

  const examQuery = useMemo(() => {
    const p = new URLSearchParams({ page: String(examPage), pageSize: String(PAGE_SIZE) });
    if (examStatus) p.set('status', examStatus);
    if (examApplied.trim()) p.set('kw', examApplied.trim());
    return p.toString();
  }, [examPage, examStatus, examApplied]);

  const loadDocs = useCallback(() => {
    setLoading(true);
    endpoints
      .publishDocuments(docQuery)
      .then((r: any) => {
        setDocs((prev) => (docPage > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setDocTotal(r.total || 0);
        setDocStats(r.stats || {});
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [docQuery, docPage]);

  const loadExams = useCallback(() => {
    setLoading(true);
    endpoints
      .publishExams(examQuery)
      .then((r: any) => {
        setExams((prev) => (examPage > 1 ? [...prev, ...(r.items || [])] : r.items || []));
        setExamTotal(r.total || 0);
        setExamStats(r.stats || {});
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [examQuery, examPage]);

  useEffect(() => {
    loadDocs();
  }, [loadDocs]);

  useEffect(() => {
    loadExams();
  }, [loadExams]);

  const refreshBoth = () => {
    loadDocs();
    loadExams();
  };

  /* ---------- 预览 ---------- */
  const openPreview = async (d: any) => {
    try {
      const full: any = await endpoints.document(d.id);
      setPreview(full);
      setPreviewOpen(true);
    } catch {
      /* 接口层已提示 */
    }
  };

  /* ---------- 审核 ---------- */
  const submitReview = async () => {
    if (!review) return;
    if (review.action === 'reject' && !note.trim()) {
      msg.warning('驳回时请填写原因');
      return;
    }
    setReviewing(true);
    try {
      await endpoints.reviewPublishDoc(review.doc.id, { action: review.action, note });
      msg.success(review.action === 'approve' ? '审核通过，可发布考试' : '已驳回，组卷人可修改后重新提交');
      setReview(null);
      setNote('');
      loadDocs();
    } catch {
      /* 接口层已提示 */
    } finally {
      setReviewing(false);
    }
  };

  /* ---------- 发布 ---------- */
  const openPublish = (d: any) => {
    setPub(d);
    setForm({
      title: d.title,
      type: 'skill_exam',
      duration: Number(d.duration) || 60,
      passRate: 60,
      startLocal: dayjs().format(DT_FMT),
      endLocal: dayjs().add(90, 'day').endOf('day').format(DT_FMT),
      allowBacktrack: true,
      shuffleQuestion: false,
      shuffleOption: true,
      remark: ''
    });
  };

  const doPublish = async () => {
    if (!pub || !form) return;
    const title = String(form.title || '').trim();
    if (!title) {
      msg.warning('请填写考试名称');
      return;
    }
    if (!form.startLocal || !form.endLocal) {
      msg.warning('请填写开放时间与截止时间');
      return;
    }
    if (!dayjs(form.endLocal).isAfter(dayjs(form.startLocal))) {
      msg.warning('截止时间必须晚于开放时间');
      return;
    }
    setPublishing(true);
    try {
      const r: any = await endpoints.publishExam(pub.id, {
        title,
        type: form.type,
        duration: form.duration,
        passRate: form.passRate,
        startAt: dayjs(form.startLocal).toISOString(),
        endAt: dayjs(form.endLocal).toISOString(),
        allowBacktrack: form.allowBacktrack,
        shuffleQuestion: form.shuffleQuestion,
        shuffleOption: form.shuffleOption,
        answerPolicy: 'after_grading',
        remark: form.remark
      });
      msg.success(`「${r.title}」已发布，学生端考试大厅即时可见`);
      setPub(null);
      setForm(null);
      refreshBoth();
      setTab('exams');
      setExamPage(1);
    } catch {
      /* 接口层已提示 */
    } finally {
      setPublishing(false);
    }
  };

  const toggleExam = (e: any) => {
    const offline = e.status === 'published';
    modal.confirm({
      title: offline ? '下架考试' : '重新上架',
      content: offline
        ? `下架后学生将无法在考试大厅看到「${e.title}」，已产生的成绩保留。`
        : `上架后「${e.title}」将立即出现在学生考试大厅。`,
      okText: offline ? '确认下架' : '确认上架',
      cancelText: '取消',
      okButtonProps: { danger: offline },
      onOk: async () => {
        await endpoints.setExamStatus(e.id, offline ? 'archived' : 'published');
        msg.success(offline ? '已下架，学生端不再展示' : '已重新上架');
        refreshBoth();
      }
    });
  };

  const removeExam = (e: any) => {
    modal.confirm({
      title: '删除该考试及试卷？',
      content: '已有答卷的考试不能删除，请先下架保留成绩。',
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        await endpoints.deleteExam(e.id);
        msg.success('考试已删除');
        refreshBoth();
      }
    });
  };

  /** 题型 chips：字典里 admission_exam 与 skill_exam 同标签（准入考试下线后的历史编码），
   *  移动端按标签去重，避免出现两个一模一样的「专项考试」按钮；PC 仍保留全量下拉。 */
  const typeOptions = useMemo(() => {
    const seen = new Set<string>();
    return dictOptions('examType').filter((o) => {
      if (seen.has(o.label)) return false;
      seen.add(o.label);
      return true;
    });
  }, []);

  const REVIEW_CHIPS: [string, string][] = [
    ['', '全部'],
    ...dictOptions('reviewStatus').map((o) => [o.value, o.label] as [string, string])
  ];

  return (
    <div className="m-pb-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>考试发布</h2>
          <span>审核文档 → 发布考试 → 学生作答</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="刷新" onClick={refreshBoth} disabled={loading}>
          <ReloadOutlined spin={loading} />
        </button>
      </div>

      <div className="m-chips">
        {([
          ['review', `文档审核${docStats.pending ? ` ${docStats.pending}` : ''}`],
          ['exams', `已发布考试${examStats.published ? ` ${examStats.published}` : ''}`]
        ] as const).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${tab === k ? ' on' : ''}`} onClick={() => setTab(k)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'review' ? (
        <>
          <div className="m-sc-stats">
            <div className="m-sc-stat">
              <span>待审核文档</span>
              <b>
                {docStats.pending || 0}
                <i>份 · 通过后才能发布</i>
              </b>
            </div>
            <div className="m-sc-stat">
              <span>通过待发布</span>
              <b>{docStats.approved || 0}</b>
            </div>
            <div className="m-sc-stat">
              <span>已驳回</span>
              <b>{docStats.rejected || 0}</b>
            </div>
            <div className="m-sc-stat">
              <span>已发布考试</span>
              <b>
                {docStats.published || 0}
                <i>场</i>
              </b>
            </div>
          </div>

          <div className="m-ai-bar">
            <Input
              allowClear
              prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
              placeholder="文档名称 / 学科"
              className="m-mg-search m-ai-search"
              value={docKw}
              onChange={(e) => setDocKw(e.target.value)}
              onPressEnter={() => {
                setDocPage(1);
                setDocApplied(docKw);
              }}
            />
            <Button
              className="m-ai-filter-btn"
              onClick={() => {
                setDocPage(1);
                setDocApplied(docKw);
              }}
            >
              <SearchOutlined /> 搜索
            </Button>
          </div>

          <div className="m-chips m-mg-sub-chips">
            {REVIEW_CHIPS.map(([k, label]) => (
              <button
                key={k || 'all'}
                type="button"
                className={`m-chip${reviewFilter === k ? ' on' : ''}`}
                onClick={() => {
                  setDocPage(1);
                  setReviewFilter(k);
                }}
              >
                {label}
              </button>
            ))}
            <span className="m-hint m-mg-count">共 {docTotal} 份</span>
          </div>

          {loading && docs.length === 0 && <PageLoading tip="正在加载文档…" minHeight={200} />}
          {!loading && docs.length === 0 && (
            <PageEmpty description="文档库暂无符合条件的试卷，去「文档库 → 选题组卷」生成" />
          )}

          {docs.map((d: any) => {
            const ps = publishState(d);
            const canApprove = d.examStatus !== 'published' && d.reviewStatus !== 'approved';
            const canReject = d.examStatus !== 'published' && d.reviewStatus !== 'rejected';
            const canPublish = d.reviewStatus === 'approved' && d.examStatus !== 'published';
            return (
              <article className="m-mg-card" key={d.id}>
                <div className="m-mg-top">
                  <b onClick={() => openPreview(d)}>{d.title}</b>
                  <span className={`m-badge ${ps.tone}`}>{ps.label}</span>
                </div>
                <div className="m-mg-sub">{d.courseName || '未关联课程'}</div>
                <div className="m-mg-metrics">
                  <span>题量 <b>{d.questionCount ?? 0}</b></span>
                  <span>总分 <b>{formatScore(d.totalScore)}</b></span>
                  <span>组卷人 <b>{d.createdByName || '—'}</b></span>
                </div>
                <div className="m-mg-tags">
                  <StatusBadge kind="reviewStatus" value={d.reviewStatus} />
                  <span className="m-hint">组卷 {formatDateTime(d.createdAt)}</span>
                </div>
                {d.reviewNote && (
                  <p className="m-pb-note">审核意见：{d.reviewNote}</p>
                )}
                <div className="m-mg-acts">
                  <button type="button" className="m-mg-act" onClick={() => openPreview(d)}>
                    <EyeOutlined /> 预览
                  </button>
                  {canApprove && (
                    <button
                      type="button"
                      className="m-mg-act primary"
                      onClick={() => {
                        setReview({ doc: d, action: 'approve' });
                        setNote('');
                      }}
                    >
                      <CheckCircleOutlined /> 通过
                    </button>
                  )}
                  {canReject && (
                    <button
                      type="button"
                      className="m-mg-act"
                      onClick={() => {
                        setReview({ doc: d, action: 'reject' });
                        setNote('');
                      }}
                    >
                      <CloseCircleOutlined /> 驳回
                    </button>
                  )}
                  {canPublish && (
                    <button type="button" className="m-mg-act primary" onClick={() => openPublish(d)}>
                      <RocketOutlined /> {d.examStatus === 'archived' ? '重新发布' : '发布考试'}
                    </button>
                  )}
                  {d.examStatus === 'published' && (
                    <button type="button" className="m-mg-act" onClick={() => nav(`/stats/${d.examId}`)}>
                      <BarChartOutlined /> 看板
                    </button>
                  )}
                </div>
              </article>
            );
          })}

          {docs.length > 0 && docs.length < docTotal && (
            <div className="m-sc-more">
              <Button block loading={loading} onClick={() => setDocPage(docPage + 1)}>
                加载更多（{docs.length}/{docTotal}）
              </Button>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="m-sc-stats">
            <div className="m-sc-stat">
              <span>已发布考试</span>
              <b>
                {examStats.published || 0}
                <i>场 · 学生端可见</i>
              </b>
            </div>
            <div className="m-sc-stat">
              <span>已下架</span>
              <b>{examStats.archived || 0}</b>
            </div>
            <div className="m-sc-stat">
              <span>文档发布</span>
              <b>{examStats.doclib || 0}</b>
            </div>
            <div className="m-sc-stat">
              <span>学生答卷</span>
              <b>
                {examStats.attempts || 0}
                <i>份 · 待阅 {examStats.pendingGrading || 0}</i>
              </b>
            </div>
          </div>

          <div className="m-ai-bar">
            <Input
              allowClear
              prefix={<SearchOutlined style={{ color: '#A3B0C2' }} />}
              placeholder="考试名称"
              className="m-mg-search m-ai-search"
              value={examKw}
              onChange={(e) => setExamKw(e.target.value)}
              onPressEnter={() => {
                setExamPage(1);
                setExamApplied(examKw);
              }}
            />
            <Button
              className="m-ai-filter-btn"
              onClick={() => {
                setExamPage(1);
                setExamApplied(examKw);
              }}
            >
              <SearchOutlined /> 搜索
            </Button>
          </div>

          <div className="m-chips m-mg-sub-chips">
            {([['', '全部'], ['published', '已发布'], ['archived', '已下架']] as [string, string][]).map(([k, label]) => (
              <button
                key={k || 'all'}
                type="button"
                className={`m-chip${examStatus === k ? ' on' : ''}`}
                onClick={() => {
                  setExamPage(1);
                  setExamStatus(k);
                }}
              >
                {label}
              </button>
            ))}
            <span className="m-hint m-mg-count">共 {examTotal} 场</span>
          </div>

          {loading && exams.length === 0 && <PageLoading tip="正在加载考试…" minHeight={200} />}
          {!loading && exams.length === 0 && <PageEmpty description="还没有发布任何考试" />}

          {exams.map((e: any) => (
            <article className="m-mg-card" key={e.id}>
              <div className="m-mg-top">
                <b>{e.title}</b>
                <StatusBadge kind="examStatus" value={e.status} />
              </div>
              <div className="m-mg-metrics">
                <span>题量 <b>{e.questionCount ?? 0}</b></span>
                <span>总分 <b>{formatScore(e.totalScore)}</b></span>
                <span>时长 <b>{formatDuration(e.duration)}</b></span>
              </div>
              <div className="m-mg-sub" style={{ marginTop: 6 }}>
                {formatDateTimeRange(e.startAt, e.endAt)}
              </div>
              <div className="m-mg-metrics">
                <span>参考 <b>{e.attemptCount ?? 0}</b> 人</span>
                <span>已出分 <b>{e.gradedCount ?? 0}</b></span>
                {e.avgScore !== null && e.avgScore !== undefined && <span>均分 <b>{formatScore(e.avgScore)}</b></span>}
              </div>
              <div className="m-mg-tags">
                <StatusBadge kind="examType" value={e.type} />
                <span className="m-hint">
                  {e.publishedByName ? `发布人 ${e.publishedByName}` : '—'}
                  {e.documentTitle ? ` · 来源「${e.documentTitle}」` : ' · 平台预置'}
                </span>
              </div>
              <div className="m-mg-acts">
                <button type="button" className="m-mg-act" onClick={() => nav(`/stats/${e.id}`)}>
                  <BarChartOutlined /> 看板
                </button>
                <button
                  type="button"
                  className={`m-mg-act${e.status === 'published' ? ' danger' : ' primary'}`}
                  onClick={() => toggleExam(e)}
                >
                  {e.status === 'published' ? '下架' : '上架'}
                </button>
                {isAdmin && (
                  <button type="button" className="m-mg-act" onClick={() => removeExam(e)}>
                    删除
                  </button>
                )}
              </div>
            </article>
          ))}

          {exams.length > 0 && exams.length < examTotal && (
            <div className="m-sc-more">
              <Button block loading={loading} onClick={() => setExamPage(examPage + 1)}>
                加载更多（{exams.length}/{examTotal}）
              </Button>
            </div>
          )}
        </>
      )}

      {/* 文档预览：复用 PC 的 PAPER_CSS + paperBody，移动端只压缩内边距与外边距 */}
      <Drawer
        title={preview?.title || '文档预览'}
        placement="bottom"
        height="92%"
        open={previewOpen}
        onClose={() => setPreviewOpen(false)}
        rootClassName="m-drawer"
        styles={{ body: { padding: 0 } }}
        destroyOnClose
      >
        <style>{PAPER_CSS}</style>
        <div className="m-pb-paper">
          {preview && (
            <div className="yj-paper" dangerouslySetInnerHTML={{ __html: paperBody(preview, true) }} />
          )}
        </div>
      </Drawer>

      {/* 审核：通过可留意见，驳回必填原因（与 PC 的校验一致） */}
      <Drawer
        title={review?.action === 'approve' ? '审核通过' : '驳回文档'}
        placement="bottom"
        height="auto"
        open={!!review}
        onClose={() => setReview(null)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '4px 14px 18px' } }}
        destroyOnClose
      >
        {review && (
          <>
            <p className="m-pb-docbrief">
              {review.doc.title}（{review.doc.questionCount} 题 / {formatScore(review.doc.totalScore)} 分）
            </p>
            <div className="m-ai-form">
              <label>
                <span>{review.action === 'approve' ? '审核意见（可选）' : '驳回原因（必填）'}</span>
                <Input.TextArea
                  rows={3}
                  maxLength={120}
                  showCount
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={
                    review.action === 'approve'
                      ? '如：题量、分值、知识点分布核对无误'
                      : '如：第 3 题答案有误，请修改后重新提交'
                  }
                />
              </label>
            </div>
            <div className="m-ai-form-acts">
              <button type="button" className="m-mg-act" onClick={() => setReview(null)}>
                取消
              </button>
              <button
                type="button"
                className={`m-gr-submit${review.action === 'reject' ? ' danger' : ''}`}
                disabled={reviewing}
                onClick={submitReview}
              >
                {review.action === 'approve' ? '确认通过' : '确认驳回'}
              </button>
            </div>
          </>
        )}
      </Drawer>

      {/* 发布表单：PC 弹窗的 6 组字段 + 3 个开关全部保留，时间用原生 datetime-local */}
      <Drawer
        title="发布在线考试"
        placement="bottom"
        height="92%"
        open={!!pub}
        onClose={() => setPub(null)}
        rootClassName="m-drawer"
        styles={{ body: { padding: '0 14px 18px' } }}
        destroyOnClose
      >
        {pub && form && (
          <div className="m-pb-form">
            <div className="m-pb-src">
              <b>{pub.title}</b>
              <span>
                {pub.questionCount} 题 · {formatScore(pub.totalScore)} 分 · 组卷人 {pub.createdByName || '—'}
              </span>
              <i>发布后按当前文档快照生成独立试卷，题库后续变动不影响本场考试。</i>
            </div>

            <div className="m-ai-form">
              <label>
                <span>考试名称</span>
                <Input
                  value={form.title}
                  maxLength={60}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </label>

              <label>
                <span>考试类型</span>
                <div className="m-pb-types">
                  {typeOptions.map((o) => (
                    <button
                      key={o.value}
                      type="button"
                      className={`m-chip${form.type === o.value ? ' on' : ''}`}
                      onClick={() => setForm({ ...form, type: o.value })}
                    >
                      {o.label}
                    </button>
                  ))}
                </div>
              </label>

              <div className="m-pb-two">
                <label>
                  <span>时长（分钟）</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={10}
                    max={300}
                    className="m-pb-num"
                    value={form.duration}
                    onChange={(e) => setForm({ ...form, duration: Number(e.target.value) })}
                  />
                </label>
                <label>
                  <span>及格线（%）</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={30}
                    max={95}
                    className="m-pb-num"
                    value={form.passRate}
                    onChange={(e) => setForm({ ...form, passRate: Number(e.target.value) })}
                  />
                </label>
              </div>

              <label>
                <span>开放时间</span>
                <input
                  type="datetime-local"
                  className="m-pb-dt"
                  value={form.startLocal}
                  onChange={(e) => setForm({ ...form, startLocal: e.target.value })}
                />
              </label>
              <label>
                <span>截止时间</span>
                <input
                  type="datetime-local"
                  className="m-pb-dt"
                  value={form.endLocal}
                  onChange={(e) => setForm({ ...form, endLocal: e.target.value })}
                />
              </label>

              <div className="m-pb-switches">
                {([
                  ['allowBacktrack', '允许回看已答题'],
                  ['shuffleQuestion', '题目乱序'],
                  ['shuffleOption', '选项乱序']
                ] as const).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    className={`m-pb-sw${form[k] ? ' on' : ''}`}
                    onClick={() => setForm({ ...form, [k]: !form[k] })}
                  >
                    <i />
                    {label}
                  </button>
                ))}
              </div>

              <label>
                <span>考试说明</span>
                <Input.TextArea
                  rows={2}
                  maxLength={120}
                  showCount
                  value={form.remark}
                  onChange={(e) => setForm({ ...form, remark: e.target.value })}
                  placeholder="展示在学生端考试详情页，如考试范围、注意事项"
                />
              </label>
            </div>

            <div className="m-pb-foot">
              <button type="button" className="m-mg-act" onClick={() => setPub(null)}>
                取消
              </button>
              <button type="button" className="m-gr-submit" disabled={publishing} onClick={doPublish}>
                <RocketOutlined /> {publishing ? '发布中…' : '确认发布'}
              </button>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
