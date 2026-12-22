/**
 * 管理员端：学习方案上传解析（支持 .zip/.md/.txt/.json 多周方案）& 方向题库管理（含题库预览抽屉）
 */
import { useEffect, useRef, useState } from 'react';
import { App as AntApp, Checkbox, Drawer, Input } from 'antd';
import { ArrowRightOutlined, EyeOutlined, UploadOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import MobileSelectSheet from '../../components/MobileSelectSheet';
import { StatusTag } from '../../components';

const DIRECTION_OPTS = [
  { value: 'course_websec', label: '网络安全方向', courseName: 'Web 安全' },
  { value: 'course_dev', label: '警务应用开发方向', courseName: '应用开发' },
  { value: 'course_forensics', label: '电子取证方向', courseName: '电子取证' }
];

export default function MobileAiBank() {
  const nav = useNavigate();
  const { message } = AntApp.useApp();

  const [hub, setHub] = useState<any>(null);
  const [selectedCourse, setSelectedCourse] = useState<string>('ALL');

  /* 上传多周学习方案抽屉 */
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [title, setTitle] = useState('');
  const [courseId, setCourseId] = useState('course_websec');
  const [fileName, setFileName] = useState('');
  const [base64Content, setBase64Content] = useState('');
  const [autoCreateBanks, setAutoCreateBanks] = useState(true);
  const [clearMock, setClearMock] = useState(false);

  /* 题库预览抽屉（分页加载：首屏一页，底部可继续加载更多） */
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewData, setPreviewData] = useState<any>(null);
  const [previewType, setPreviewType] = useState<string>('');
  const [previewBankId, setPreviewBankId] = useState<string>('');
  const [previewLoadingMore, setPreviewLoadingMore] = useState(false);
  const previewReqRef = useRef(0);

  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [previewError, setPreviewError] = useState(false);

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

  /* 服务端实时同步：题库发布 / 试卷发布后题库状态自动刷新 */
  useSyncRefresh(['bank.published', 'exam.published'], () => load());

  const PREVIEW_PAGE_SIZE = 30;

  const openBankPreview = async (bankId: string, type = '') => {
    const reqId = previewReqRef.current + 1;
    previewReqRef.current = reqId;
    setPreviewBankId(bankId);
    setPreviewType(type);
    setPreviewOpen(true);
    setPreviewData(null);
    setPreviewError(false);
    setPreviewLoadingMore(false);
    try {
      const r = await endpoints.v2PreviewBank(bankId, `page=1&pageSize=${PREVIEW_PAGE_SIZE}${type ? `&type=${type}` : ''}`);
      if (previewReqRef.current !== reqId) return;
      setPreviewData(r);
    } catch {
      if (previewReqRef.current === reqId) setPreviewError(true);
    }
  };

  /* 题库预览加载下一页：保留已显示题目，把新一页追加到列表末尾（支持 420 题全量逐页查看） */
  const loadMorePreview = async () => {
    if (!previewData || previewLoadingMore) return;
    const loaded = (previewData.items || []).length;
    const total = Number(previewData.total) || 0;
    if (loaded >= total) return;
    const reqId = previewReqRef.current;
    const nextPage = (Number(previewData.page) || 1) + 1;
    setPreviewLoadingMore(true);
    try {
      const r = await endpoints.v2PreviewBank(
        previewBankId,
        `page=${nextPage}&pageSize=${PREVIEW_PAGE_SIZE}${previewType ? `&type=${previewType}` : ''}`
      );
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

  const handleFileChange = (ev: React.ChangeEvent<HTMLInputElement>) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    setFileName(f.name);
    if (!title) setTitle(f.name.replace(/\.[^.]+$/, ''));
    const reader = new FileReader();
    reader.onload = () => {
      setBase64Content(String(reader.result || ''));
    };
    reader.readAsDataURL(f);
  };

  const handleUpload = async () => {
    if (!fileName || !base64Content) {
      message.warning('请先选择要上传的压缩包或学习方案文件');
      return;
    }
    const dir = DIRECTION_OPTS.find((d) => d.value === courseId) || DIRECTION_OPTS[0];
    setUploading(true);
    try {
      const r = await endpoints.v2UploadPlanPackage({
        title: title.trim() || fileName.replace(/\.[^.]+$/, ''),
        courseId: dir.value,
        courseName: dir.courseName,
        direction: dir.label,
        fileName,
        base64Content,
        autoCreateBanks,
        clearMock,
        seedActivity: clearMock
      });
      message.success(`解析成功：共划分 ${r.weeks.length} 周、${r.totalQuestions} 道真题，已生成 ${r.createdBankCount} 套题库`);
      setUploadOpen(false);
      setFileName('');
      setBase64Content('');
      setTitle('');
      load();
    } finally {
      setUploading(false);
    }
  };

  if (!hub) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="AI 题库数据加载失败"
            description="学习方案与题库列表未能加载，请检查网络后重试"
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
  const visiblePlans = selectedCourse === 'ALL' ? plans : plans.filter((p) => p.courseId === selectedCourse);
  const visibleBanks = selectedCourse === 'ALL' ? banks : banks.filter((b) => b.courseId === selectedCourse);
  const previewLoaded = (previewData?.items || []).length;
  const previewTotal = Number(previewData?.total) || 0;
  const previewHasMore = previewLoaded < previewTotal;

  return (
    <>
      <div className="zm-top">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
          <div className="zm-tabs">
            <button type="button" className={`zm-tab${selectedCourse === 'ALL' ? ' on' : ''}`} onClick={() => setSelectedCourse('ALL')}>
              全部方向
            </button>
            {DIRECTION_OPTS.map((d) => (
              <button
                key={d.value}
                type="button"
                className={`zm-tab${selectedCourse === d.value ? ' on' : ''}`}
                onClick={() => setSelectedCourse(d.value)}
              >
                {d.courseName}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="kb-pill-btn pri"
            style={{ height: 30, padding: '0 11px', fontSize: 12 }}
            onClick={() => setUploadOpen(true)}
          >
            <UploadOutlined />
            <span>上传方案</span>
          </button>
        </div>
      </div>

      <div className="zm-sec-hd" style={{ marginTop: 4 }}>
        <h3>学习方案</h3>
      </div>

      {visiblePlans.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 14px' }}>
          <PageEmpty description="暂无学习方案，点击右上角「上传方案」导入多周压缩包" />
        </div>
      ) : (
        visiblePlans.map((p) => (
          <article key={p.id} className="kb-exam-item">
            <div className="kb-exam-top" style={{ justifyContent: 'space-between' }}>
              <h4 className="kb-exam-title">{p.title}</h4>
              <span className="kb-tag mint">共 {p.weekCount || (p.weeks || []).length} 周</span>
            </div>
            <div className="kb-exam-meta">
              <span>{p.courseName}</span>
              <span>解析真题 {p.totalQuestions || 0} 道</span>
              {p.sourceFile && <span>来源：{p.sourceFile}</span>}
            </div>
            <div className="kb-exam-foot">
              <span className="kb-exam-time">
                {(p.weeks || []).slice(0, 3).map((w: any) => w.chapterName).join(' / ')}
                {(p.weeks || []).length > 3 ? ' …' : ''}
              </span>
              <button
                type="button"
                className="kb-pill-btn pri"
                onClick={() => nav(`/workbench?mode=generate&planId=${p.id}`)}
              >
                发布题库
              </button>
            </div>
          </article>
        ))
      )}

      <div className="zm-sec-hd">
        <h3>章节题库</h3>
        <span>{visibleBanks.length} 套</span>
      </div>

      {visibleBanks.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 14px' }}>
          <PageEmpty description="暂无题库" />
        </div>
      ) : (
        visibleBanks.map((b) => (
          <article key={b.id} className="kb-exam-item">
            <div className="kb-exam-top">
              <span className={`kb-tag ${b.published ? 'mint' : 'orange'}`}>{b.published ? '已发放' : '未发放'}</span>
              <h4 className="kb-exam-title">{b.title}</h4>
            </div>
            <div className="kb-exam-meta">
              <span>{b.courseName} · {b.chapterName} · 共 {b.questionCount || 0} 题</span>
            </div>
            <div className="kb-exam-foot">
              <button type="button" className="kb-pill-btn gray" onClick={() => openBankPreview(b.id)}>
                <EyeOutlined />
                <span>预览题库</span>
              </button>
              <button
                type="button"
                className="kb-pill-btn soft"
                onClick={() => nav(`/workbench?mode=compose&bankId=${b.id}`)}
              >
                <span>发布试卷</span>
                <ArrowRightOutlined style={{ fontSize: 10 }} />
              </button>
            </div>
          </article>
        ))
      )}

      {/* 上传多周学习方案压缩包抽屉 */}
      <Drawer
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        placement="bottom"
        height="auto"
        title="上传学习方案与题库包"
        styles={{ body: { padding: '14px 16px 26px' } }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>方案文件</div>
            <label
              style={{
                display: 'block',
                padding: '18px 12px',
                borderRadius: 12,
                border: '1.5px dashed #1677ff',
                background: '#f5f9ff',
                textAlign: 'center',
                cursor: 'pointer'
              }}
            >
              <input
                type="file"
                accept=".zip,.md,.txt,.json"
                onChange={handleFileChange}
                style={{ display: 'none' }}
              />
              <UploadOutlined style={{ fontSize: 22, color: '#1677ff' }} />
              <div style={{ fontSize: 13.5, fontWeight: 700, color: '#1677ff', marginTop: 6 }}>
                {fileName || '选择 .zip / .md / .txt / .json 文件'}
              </div>
            </label>
          </div>

          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>专业方向</div>
            <MobileSelectSheet
              value={courseId}
              onChange={setCourseId}
              placeholder="选择专业方向"
              title="专业方向"
              ariaLabel="专业方向"
              options={DIRECTION_OPTS.map((d) => ({ value: d.value, label: d.label, desc: d.courseName }))}
            />
          </div>

          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>方案名称</div>
            <Input size="large" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：25网二 Web安全 13 周学习方案" />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <Checkbox checked={autoCreateBanks} onChange={(e) => setAutoCreateBanks(e.target.checked)}>
              解析后一次自动生成全部周次的对应题库
            </Checkbox>
            <Checkbox checked={clearMock} onChange={(e) => setClearMock(e.target.checked)}>
              导入前清空旧模拟数据（仅保留本次上传的真题）
            </Checkbox>
          </div>

          <button
            type="button"
            disabled={uploading}
            onClick={handleUpload}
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
            {uploading ? '正在解压并解析全部章节与真题…' : '开始上传并解析生成'}
          </button>
        </div>
      </Drawer>

      {/* 题库预览抽屉 */}
      <Drawer
        open={previewOpen}
        onClose={() => {
          previewReqRef.current += 1;
          setPreviewLoadingMore(false);
          setPreviewOpen(false);
        }}
        placement="bottom"
        height="85vh"
        title={previewData?.bank?.title || '题库预览'}
        styles={{ body: { padding: '12px 14px 24px', background: '#f5f7fa' } }}
      >
        {previewError ? (
          <PageError
            title="题库预览加载失败"
            description="请检查网络后重试"
            onRetry={() => openBankPreview(previewBankId, previewType)}
            style={{ marginBottom: 0 }}
          />
        ) : !previewData ? (
          <PageLoading tip="正在加载题库题目…" minHeight={200} />
        ) : (
          <>
            <div className="m-chips">
              {[
                ['', `全部 ${Object.values(previewData.byType || {}).reduce((a: any, b: any) => a + b, 0)}`],
                ['single', `单选 ${previewData.byType?.single || 0}`],
                ['multiple', `多选 ${previewData.byType?.multiple || 0}`],
                ['judge', `判断 ${previewData.byType?.judge || 0}`],
                ['essay', `论述 ${previewData.byType?.essay || 0}`]
              ].map(([t, lbl]) => (
                <button
                  key={t || 'all'}
                  type="button"
                  className={`m-chip${previewType === t ? ' on' : ''}`}
                  onClick={() => openBankPreview(previewBankId, t)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="bank-preview-count">
              共 {previewTotal} 题 · 已显示 {previewLoaded} 题
            </div>

            {(previewData.items || []).map((q: any, idx: number) => (
              <div key={q.id} className="m-card" style={{ padding: 13 }}>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 6 }}>
                  <span className="kb-tag blue">#{idx + 1}</span>
                  <StatusTag kind="questionType" value={q.type} />
                  <span style={{ fontSize: 12, color: '#8c98ad' }}>{q.id}</span>
                </div>
                <div style={{ fontSize: 14, fontWeight: 600, color: '#111827', lineHeight: 1.55 }}>{q.stem}</div>
                {(q.options || []).length > 0 && (
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 13, color: '#4b5563' }}>
                    {q.options.map((o: any) => (
                      <div key={o.id}>
                        <b>{o.id}.</b> {o.content}
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#f8fafc', fontSize: 12.5, lineHeight: 1.55 }}>
                  <div>
                    <b style={{ color: '#059669' }}>参考答案：</b>
                    {Array.isArray(q.answer) ? q.answer.join('、') : q.answer === 'T' ? '正确' : q.answer === 'F' ? '错误' : String(q.answer || '')}
                  </div>
                  {q.analysis && (
                    <div style={{ marginTop: 4, color: '#475569' }}>
                      <b>解析：</b>
                      {q.analysis.slice(0, 180)}
                      {q.analysis.length > 180 ? '…' : ''}
                    </div>
                  )}
                </div>
              </div>
            ))}

            <div className="bank-preview-more">
              {previewHasMore ? (
                <button
                  type="button"
                  className="kb-pill-btn soft"
                  disabled={previewLoadingMore}
                  onClick={loadMorePreview}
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
          </>
        )}
      </Drawer>
    </>
  );
}
