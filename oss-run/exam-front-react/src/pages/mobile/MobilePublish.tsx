/**
 * 管理员端：考试与题库发布中心（含题库预览 + 考卷预览；答案开放口径：学员交卷后仅见分数，考试时间结束后自动开放答案与解析）
 */
import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Drawer } from 'antd';
import { EyeOutlined, LockOutlined, UnlockOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { formatDateTime, formatDateTimeRange } from '../../utils/format';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';
import PageEmpty from '../../components/PageEmpty';
import { StatusTag } from '../../components';
import { AdminFeedbackInbox } from '../../components/MobileSupport';

export default function MobilePublish() {
  const nav = useNavigate();
  const { message, modal } = AntApp.useApp();
  const [hub, setHub] = useState<any>(null);
  const [tab, setTab] = useState<'banks' | 'exams'>('banks');
  const [busyId, setBusyId] = useState<string>('');

  const [previewKind, setPreviewKind] = useState<'bank' | 'exam' | null>(null);
  const [previewData, setPreviewData] = useState<any>(null);
  const [previewLoadingMore, setPreviewLoadingMore] = useState(false);
  const previewReqRef = useRef(0);

  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const load = () => {
    setLoadError(false);
    endpoints
      .v2AdminPublishHub()
      .then(setHub)
      .catch(() => setLoadError(true));
  };

  useEffect(() => {
    load();
  }, [reloadKey]);

  /* 服务端实时同步：其他管理员发布/下架试卷或题库、学员交卷后，发布中心数据自动刷新 */
  useSyncRefresh(['exam.published', 'exam.status', 'bank.published', 'exam.submitted', 'exam.graded'], () => setReloadKey((k) => k + 1));

  if (!hub) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="考试发布中心加载失败"
            description="请检查网络连接后重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载发布中心…" minHeight={280} />;
  }

  const stats = hub.stats || {};
  const banks: any[] = hub.banks || [];
  const exams: any[] = hub.exams || [];
  const pendingBanks = Math.max(0, (stats.bankCount || 0) - (stats.publishedBankCount || 0));

  const previewItems: any[] = previewData?.items || [];
  const previewLoaded = previewItems.length;
  const previewTotal = Number(previewData?.total) || previewItems.length;
  const previewHasMore = previewKind === 'bank' && previewLoaded < previewTotal;

  /* 考卷预览：按实际题目动态统计各题型题量与总分（题量可调后不再固定 5/5/10/2 与 100 分） */
  const EXAM_TYPE_META: { type: string; label: string }[] = [
    { type: 'single', label: '单选' },
    { type: 'multiple', label: '多选' },
    { type: 'judge', label: '判断' },
    { type: 'essay', label: '论述' }
  ];
  const examTypeStats = EXAM_TYPE_META.map(({ type, label }) => {
    const rows = previewItems.filter((q) => q.type === type);
    return {
      type,
      label,
      count: rows.length,
      score: rows.reduce((sum, q) => sum + (Number(q.score) || 0), 0)
    };
  }).filter((x) => x.count > 0);
  const examPreviewTotalScore = examTypeStats.reduce((sum, x) => sum + x.score, 0);

  const toggleBank = (bank: any) => {
    const run = async () => {
      setBusyId(bank.id);
      try {
        await endpoints.v2PublishBank(bank.id, !bank.published);
        message.success(!bank.published ? `「${bank.title}」已发放给学员刷题` : `已撤回题库「${bank.title}」`);
        load();
      } finally {
        setBusyId('');
      }
    };
    if (bank.published) {
      modal.confirm({
        title: '确认撤回题库发放？',
        content: `撤回后，学员端将暂时无法刷「${bank.title}」，可随时重新发放。`,
        okText: '确认撤回',
        cancelText: '取消',
        onOk: run
      });
    } else {
      run();
    }
  };

  const PREVIEW_PAGE_SIZE = 25;

  const closePreview = () => {
    previewReqRef.current += 1;
    setPreviewLoadingMore(false);
    setPreviewKind(null);
  };

  const openBankPreview = async (bankId: string) => {
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    setPreviewKind('bank');
    setPreviewData(null);
    setPreviewLoadingMore(false);
    try {
      const r = await endpoints.v2PreviewBank(bankId, `page=1&pageSize=${PREVIEW_PAGE_SIZE}`);
      if (previewReqRef.current === reqId) setPreviewData(r);
    } catch {
      if (previewReqRef.current === reqId) message.warning('题库预览加载失败，请重试');
    }
  };

  /* 题库预览加载下一页：追加到已显示列表末尾，支持逐页看完整题库（如 420 题） */
  const loadMoreBankPreview = async () => {
    const bankId = previewData?.bank?.id;
    if (!bankId || !previewData || previewLoadingMore) return;
    const loaded = (previewData.items || []).length;
    const total = Number(previewData.total) || 0;
    if (loaded >= total) return;
    const reqId = previewReqRef.current;
    const nextPage = (Number(previewData.page) || 1) + 1;
    setPreviewLoadingMore(true);
    try {
      const r = await endpoints.v2PreviewBank(bankId, `page=${nextPage}&pageSize=${PREVIEW_PAGE_SIZE}`);
      if (previewReqRef.current !== reqId) return;
      setPreviewData((prev: any) => {
        if (!prev) return r;
        return { ...r, items: [...(prev.items || []), ...((r && r.items) || [])] };
      });
    } catch {
      if (previewReqRef.current === reqId) message.warning('加载更多题目失败，请重试');
    } finally {
      if (previewReqRef.current === reqId) setPreviewLoadingMore(false);
    }
  };

  const openExamPreview = async (examId: string) => {
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    setPreviewKind('exam');
    setPreviewData(null);
    setPreviewLoadingMore(false);
    try {
      const r = await endpoints.v2PreviewExam(examId);
      if (previewReqRef.current === reqId) setPreviewData(r);
    } catch {
      if (previewReqRef.current === reqId) message.warning('考卷预览加载失败，请重试');
    }
  };

  return (
    <>
      <div className="zm-top">
        <div className="zm-top-row">
          <div className="zm-tabs" data-swipe-tabs role="tablist" aria-label="发放视图切换">
            <button type="button" className={`zm-tab${tab === 'banks' ? ' on' : ''}`} onClick={() => setTab('banks')}>
              题库发放
            </button>
            <button type="button" className={`zm-tab${tab === 'exams' ? ' on' : ''}`} onClick={() => setTab('exams')}>
              绑定周考
            </button>
          </div>
          <AdminFeedbackInbox />
        </div>
      </div>

      <div className="zm-qtwo">
        <button type="button" className="zm-qcard" onClick={() => setTab('banks')}>
          <span className="zm-qcard-top blue">周一题库发放</span>
          <div className="zm-qcard-body">
            <div>
              <b>{stats.publishedBankCount || 0}</b>
              <span>已发放</span>
            </div>
            <div>
              <b style={{ color: '#f97316' }}>{pendingBanks}</b>
              <span>待发放</span>
            </div>
          </div>
        </button>

        <button type="button" className="zm-qcard" onClick={() => setTab('exams')}>
          <span className="zm-qcard-top orange">周五绑定周考</span>
          <div className="zm-qcard-body">
            <div>
              <b>{stats.examCount || 0}</b>
              <span>已发布</span>
            </div>
            <div>
              <b style={{ color: '#1677ff' }}>{stats.releasedAnswerCount || 0}</b>
              <span>已到点开放答案</span>
            </div>
          </div>
        </button>
      </div>

      {tab === 'banks' ? (
        banks.length === 0 ? (
          <div className="m-card" style={{ padding: '24px 16px' }}>
            <PageEmpty description="暂无题库，请先前往「方案题库」上传多周压缩包" />
          </div>
        ) : (
          banks.map((b) => (
            <article key={b.id} className="kb-exam-item">
              <div className="kb-exam-top">
                <span className={`kb-tag ${b.published ? 'mint' : 'orange'}`}>{b.published ? '已发放' : '待发放'}</span>
                <h4 className="kb-exam-title">{b.title}</h4>
              </div>
              <div className="kb-exam-meta">
                <span>
                  {b.courseName} · {b.chapterName} · 共 {b.questionCount || 0} 题
                </span>
              </div>
              <div className="kb-exam-foot">
                <button type="button" className="kb-pill-btn gray" onClick={() => openBankPreview(b.id)}>
                  <EyeOutlined />
                  <span>预览</span>
                </button>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="kb-pill-btn soft"
                    onClick={() => nav(`/workbench?mode=compose&bankId=${b.id}`)}
                  >
                    发布试卷
                  </button>
                  <button
                    type="button"
                    className={`kb-pill-btn ${b.published ? 'gray' : 'pri'}`}
                    disabled={busyId === b.id}
                    onClick={() => toggleBank(b)}
                  >
                    {b.published ? '撤回发放' : '发放题库'}
                  </button>
                </div>
              </div>
            </article>
          ))
        )
      ) : exams.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 16px' }}>
          <PageEmpty description="暂无绑定周考，请前往 AI 命题融合错题组卷" />
        </div>
      ) : (
        exams.map((ex) => (
          <article key={ex.id} className="kb-exam-item">
            <div className="kb-exam-top">
              <span className={`kb-tag ${ex.answerReleased ? 'mint' : 'orange'}`}>
                {ex.answerReleased ? '已开放答案' : '考试结束后开放答案'}
              </span>
              <h4 className="kb-exam-title">{ex.title}</h4>
            </div>
            <div className="kb-exam-meta">
              <span>绑定题库：{ex.bankTitle || '标准题库'}</span>
              <span>{(ex.questionIds || []).length || 22} 题 · {ex.totalScore ?? 100} 分 · {ex.duration || 20} 分钟</span>
              <span>考试时间：{formatDateTimeRange(ex.startAt, ex.endAt)}</span>
            </div>
            <div className="kb-exam-foot">
              <span className="kb-exam-time">
                <span style={{ color: ex.answerReleased ? '#059669' : '#C2761B' }}>
                  {ex.answerReleased ? <UnlockOutlined style={{ marginRight: 4 }} /> : <LockOutlined style={{ marginRight: 4 }} />}
                  {ex.answerReleased
                    ? '答案与解析：已开放'
                    : `答案与解析：交卷后仅见分数，${ex.endAt ? `${formatDateTime(ex.endAt)} 考试结束后自动开放` : '考试结束后自动开放'}`}
                </span>
              </span>
              <button type="button" className="kb-pill-btn soft" onClick={() => openExamPreview(ex.id)}>
                <EyeOutlined />
                <span>预览考卷</span>
              </button>
            </div>
          </article>
        ))
      )}

      {/* 题库 / 考卷全量预览抽屉 */}
      <Drawer
        open={!!previewKind}
        onClose={closePreview}
        placement="bottom"
        height="85vh"
        title={
          previewKind === 'exam'
            ? previewData?.exam?.title || '考卷预览'
            : previewData?.bank?.title || '题库预览'
        }
        styles={{ body: { padding: '12px 14px 24px', background: '#f5f7fa' } }}
      >
        {!previewData ? (
          <PageLoading tip="正在加载预览内容…" minHeight={200} />
        ) : (
          <>
            {previewKind === 'exam' && previewData.exam && (
              <div className="m-card" style={{ padding: 12, fontSize: 12.5, color: '#4b5563' }}>
                <div>绑定题库：<b>{previewData.exam.bankTitle}</b></div>
                <div style={{ marginTop: 4 }}>
                  试卷结构：
                  {examTypeStats.map((s) => `${s.label} ${s.count} 题(${s.score}分)`).join(' + ')} = {examPreviewTotalScore} 分 /{' '}
                  {previewData.exam.duration || 20} 分钟
                </div>
                <div style={{ marginTop: 4 }}>
                  题序：{previewData.exam.questionOrder === 'custom' ? '按发布时管理员排布固定（整卷 单选→多选→判断→论述，同题型内已打乱，全班同序）' : '默认题序（单选→多选→判断→论述）'}
                </div>
                <div style={{ marginTop: 4 }}>
                  答案开放策略：学员交卷后可立即查看分数，标准答案与解析于本场考试结束
                  {previewData.exam.endAt ? `（${formatDateTime(previewData.exam.endAt)}）` : ''}后自动开放（每人限作答 1 次，交卷后不可重考）
                </div>
              </div>
            )}
            {previewKind === 'bank' && (
              <div className="bank-preview-count">
                共 {previewTotal} 题 · 已显示 {previewLoaded} 题
              </div>
            )}
            {previewItems.map((q: any, idx: number) => (
              <div key={q.id || idx} className="m-card" style={{ padding: 13 }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                  <span className="kb-tag blue">第 {q.no || idx + 1} 题</span>
                  <StatusTag kind="questionType" value={q.type} />
                  {q.score && <span className="kb-tag orange">{q.score} 分</span>}
                </div>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#111827', lineHeight: 1.55 }}>{q.stem}</div>
                {(q.options || []).length > 0 && (
                  <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#4b5563' }}>
                    {q.options.map((o: any) => (
                      <div key={o.id}>
                        <b>{o.id}.</b> {o.content}
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#f8fafc', fontSize: 12.5 }}>
                  <b style={{ color: '#059669' }}>参考答案：</b>
                  {Array.isArray(q.answer) ? q.answer.join('、') : q.answer === 'T' ? '正确' : q.answer === 'F' ? '错误' : String(q.answer || '')}
                </div>
              </div>
            ))}
            {previewKind === 'bank' && (
              <div className="bank-preview-more">
                {previewHasMore ? (
                  <button
                    type="button"
                    className="kb-pill-btn soft"
                    disabled={previewLoadingMore}
                    onClick={loadMoreBankPreview}
                    style={{ height: 40, padding: '0 22px', fontSize: 13 }}
                  >
                    {previewLoadingMore
                      ? '正在加载更多题目…'
                      : `加载更多（还剩 ${previewTotal - previewLoaded} 题）`}
                  </button>
                ) : (
                  <span>已显示全部 {previewTotal} 题</span>
                )}
              </div>
            )}
          </>
        )}
      </Drawer>
    </>
  );
}
