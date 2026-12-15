/**
 * 管理员端：发布题库（保持原序不打乱）& 发布试卷（同卷同题，按学员随机打乱题序）
 * 题目先在平台外编制完成并在「方案题库」上传压缩包/文档，本页仅负责发布与试卷题序打乱。
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Input, Select, Slider } from 'antd';
import { CheckCircleFilled } from '@ant-design/icons';
import { useLocation } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';

export default function MobileWorkbench() {
  const loc = useLocation();
  const { message } = AntApp.useApp();

  const initMode = new URLSearchParams(loc.search).get('mode') === 'compose' ? 'compose' : 'generate';
  const initBankId = new URLSearchParams(loc.search).get('bankId') || '';
  const initPlanId = new URLSearchParams(loc.search).get('planId') || '';

  const [mode, setMode] = useState<'generate' | 'compose'>(initMode);
  const [hub, setHub] = useState<any>(null);

  /* 按学习方案勾选具体周次生成题库 */
  const [planId, setPlanId] = useState<string>(initPlanId);
  const [selectedWeeks, setSelectedWeeks] = useState<string[]>([]);
  const [generating, setGenerating] = useState(false);
  const [genResult, setGenResult] = useState<any>(null);

  /* 融合错题组卷 */
  const [bankId, setBankId] = useState<string>(initBankId);
  const [examTitle, setExamTitle] = useState<string>('');
  const [wrongBoost, setWrongBoost] = useState<number>(40);
  const [composing, setComposing] = useState(false);
  const [composeResult, setComposeResult] = useState<any>(null);

  const load = () => {
    endpoints
      .v2AdminPublishHub()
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
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!hub) return <PageLoading tip="正在加载学习方案与题库…" minHeight={280} />;

  const plans: any[] = hub.plans || [];
  const banks: any[] = hub.banks || [];
  const currentPlan = plans.find((p) => p.id === planId) || plans[0];
  const planWeeks: any[] = currentPlan?.weeks || [];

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

  const handleComposeExam = async () => {
    if (!bankId) {
      message.warning('请选择要绑定的题库');
      return;
    }
    setComposing(true);
    try {
      const b = banks.find((x) => x.id === bankId);
      const r = await endpoints.v2AiComposeExam({
        bankId,
        title: examTitle.trim() || `${b?.title || '本周'} · 周五周考`,
        wrongBoostRatio: wrongBoost / 100
      });
      setComposeResult(r);
      message.success('已发布标准周考试卷（全班同卷同题，进入考场按学员自动打乱题目顺序）');
      load();
    } finally {
      setComposing(false);
    }
  };

  return (
    <>
      <div className="zm-seg">
        <button type="button" className={mode === 'generate' ? 'on' : ''} onClick={() => setMode('generate')}>
          发布题库
        </button>
        <button type="button" className={mode === 'compose' ? 'on' : ''} onClick={() => setMode('compose')}>
          发布试卷
        </button>
      </div>

      {mode === 'generate' ? (
        <div className="m-card">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>学习方案</div>
              <Select
                style={{ width: '100%' }}
                size="large"
                value={planId}
                onChange={(v) => {
                  setPlanId(v);
                  const p = plans.find((x) => x.id === v);
                  setSelectedWeeks(p?.weeks?.[0] ? [p.weeks[0].weekKey] : []);
                }}
                options={plans.map((p) => ({ value: p.id, label: `${p.title}（${p.weekCount || 0}周）` }))}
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
      ) : (
        <div className="m-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
            <b style={{ fontSize: 15 }}>标准周考</b>
            <span style={{ fontSize: 12.5, color: '#6b788e', fontWeight: 600 }}>100 分 · 20 分钟</span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginBottom: 14, textAlign: 'center' }}>
            <div style={{ background: '#f5f8ff', borderRadius: 10, padding: '8px 4px', border: '1px solid #e5eef9' }}>
              <b style={{ display: 'block', fontSize: 15, color: '#1677ff' }}>5 题</b>
              <span style={{ fontSize: 10.5, color: '#6b788e' }}>单选 20分</span>
            </div>
            <div style={{ background: '#f5f8ff', borderRadius: 10, padding: '8px 4px', border: '1px solid #e5eef9' }}>
              <b style={{ display: 'block', fontSize: 15, color: '#1677ff' }}>5 题</b>
              <span style={{ fontSize: 10.5, color: '#6b788e' }}>多选 30分</span>
            </div>
            <div style={{ background: '#f5f8ff', borderRadius: 10, padding: '8px 4px', border: '1px solid #e5eef9' }}>
              <b style={{ display: 'block', fontSize: 15, color: '#1677ff' }}>10 题</b>
              <span style={{ fontSize: 10.5, color: '#6b788e' }}>判断 20分</span>
            </div>
            <div style={{ background: '#fff7ed', borderRadius: 10, padding: '8px 4px', border: '1px solid #fde2c8' }}>
              <b style={{ display: 'block', fontSize: 15, color: '#ea580c' }}>2 题</b>
              <span style={{ fontSize: 10.5, color: '#6b788e' }}>论述 30分</span>
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#4b5563', marginBottom: 6 }}>来源题库</div>
              <Select
                style={{ width: '100%' }}
                size="large"
                value={bankId}
                onChange={(v) => {
                  setBankId(v);
                  const b = banks.find((x) => x.id === v);
                  setExamTitle(`${b?.title || '本周'} · 周五 20 分钟周考`);
                }}
                options={banks.map((b) => ({ value: b.id, label: `${b.title}（${b.questionCount}题）` }))}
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
              {composing ? '发布中…' : '发布试卷'}
            </button>
          </div>

          {composeResult?.composition && (
            <div style={{ marginTop: 12, padding: 12, borderRadius: 10, background: '#ecfdf5', color: '#059669', fontSize: 13 }}>
              <CheckCircleFilled style={{ marginRight: 6 }} />
              试卷已发布！固定 22 题（融合高频错题 <b>{composeResult.composition.wrongBookPickedCount}</b> 道），开考按学员自动打乱题序。
            </div>
          )}
        </div>
      )}
    </>
  );
}
