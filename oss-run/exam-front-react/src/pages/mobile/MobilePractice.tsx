/**
 * 学员端日常题库刷题
 * - 选错或选对只高亮用户刚刚点选的那一个选项（红框或绿框），绝不同时标两个颜色造成混淆
 * - 允许用户多次重新选择，但仅以第一次选择向服务端提交并计入成绩与错题本
 * - 选错时触发动态震动动画 + 手机物理震动提醒
 * - 底部超星学习通式对称三段栏：上一题 | 答题卡 | 下一题（末题变提交）
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Drawer } from 'antd';
import {
  AppstoreOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  LeftOutlined,
  LoadingOutlined,
  RightOutlined
} from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import PageError from '../../components/PageError';
import { StatusTag } from '../../components';

export default function MobilePractice() {
  const { bankId } = useParams();
  const nav = useNavigate();
  const { message } = AntApp.useApp();

  const [data, setData] = useState<any>(null);
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  /** 仅记录每道题第一次提交的官方判定结果（用于错题与成绩口径，同时缓存参考答案） */
  const [firstResults, setFirstResults] = useState<Record<string, any>>({});
  /** 当前最新一次选择是否答对（用于多次重选时的单色边框反馈；只使用服务端返回的判定） */
  const [latestCorrect, setLatestCorrect] = useState<Record<string, boolean>>({});
  /** 重选后正在等待服务端核对 */
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [shakeKey, setShakeKey] = useState<string>('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!bankId) return;
    let alive = true;
    setLoadError(false);
    endpoints
      .v2BankQuestions(bankId, 50)
      .then((r: any) => {
        if (!alive) return;
        setData(r);
        setIdx(0);
        setAnswers({});
        setFirstResults({});
        setLatestCorrect({});
      })
      .catch(() => {
        if (alive) setLoadError(true);
      });
    return () => {
      alive = false;
    };
  }, [bankId, reloadKey]);

  if (!data) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="题库题目加载失败"
            description="请检查网络连接后重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载题库题目…" minHeight={280} />;
  }

  const list: any[] = data.questions || [];
  if (!list.length) {
    return (
      <div className="m-card" style={{ padding: '28px 16px' }}>
        <PageEmpty description="该题库暂时还没有题目" />
      </div>
    );
  }

  const cur = list[Math.min(idx, list.length - 1)];
  const isLast = idx === list.length - 1;
  const isMulti = cur.type === 'multiple';
  const isEssay = cur.type === 'essay' || cur.type === 'short';
  const selected = answers[cur.id];
  const firstRes = firstResults[cur.id];
  const curIsRight = latestCorrect[cur.id];

  const opts: any[] =
    cur.options && cur.options.length
      ? cur.options
      : cur.type === 'judge'
        ? [
            { id: 'T', content: '正确' },
            { id: 'F', content: '错误' }
          ]
        : [];

  const triggerWrongShake = (optId: string) => {
    setShakeKey(`${cur.id}:${optId}:${Date.now()}`);
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(120);
      } catch {
        /* 忽略不支持设备 */
      }
    }
  };

  /** 重选后的判定只向服务端请求，客户端不保存正确答案、不本地比对 */
  const checkAnswer = async (ans: any, optForShake = '') => {
    setChecking((prev) => ({ ...prev, [cur.id]: true }));
    try {
      const r = await endpoints.v2PracticeSubmit(bankId!, {
        questionId: cur.id,
        answer: ans,
        checkOnly: true
      });
      setLatestCorrect((prev) => ({ ...prev, [cur.id]: !!r.correct }));
      if (!r.correct) triggerWrongShake(optForShake);
    } catch {
      /* 判定失败时保留上一次服务端结果，不本地推断正确与否 */
    } finally {
      setChecking((prev) => ({ ...prev, [cur.id]: false }));
    }
  };

  const evaluateOrSubmit = async (ans: any, optForShake = '') => {
    const hasAns = Array.isArray(ans) ? ans.length > 0 : String(ans || '').trim().length > 0;
    if (!hasAns) return;

    // 首次作答：上报服务端并计入成绩与错题本
    if (!firstRes) {
      setBusy(true);
      try {
        const r = await endpoints.v2PracticeSubmit(bankId!, { questionId: cur.id, answer: ans });
        setFirstResults((prev) => ({ ...prev, [cur.id]: r }));
        setLatestCorrect((prev) => ({ ...prev, [cur.id]: !!r.correct }));
        if (!r.correct) triggerWrongShake(optForShake);
        endpoints.v2TrackEvent({ type: 'bank_practice', bankId, questionId: cur.id }).catch(() => {});
      } finally {
        setBusy(false);
      }
      return;
    }

    // 后续多次重选：仅向服务端核对，不再重复记错题或改写首次成绩
    await checkAnswer(ans, optForShake);
  };

  const pickOption = async (optId: string) => {
    if (isMulti) {
      const arr: string[] = Array.isArray(selected) ? [...selected] : [];
      const next = arr.includes(optId) ? arr.filter((x) => x !== optId) : [...arr, optId].sort();
      setAnswers((prev) => ({ ...prev, [cur.id]: next }));
      if (firstRes && next.length > 0) await checkAnswer(next, optId);
    } else {
      setAnswers((prev) => ({ ...prev, [cur.id]: optId }));
      await evaluateOrSubmit(optId, optId);
    }
  };

  const handleNextOrSubmit = async () => {
    const ans = answers[cur.id];
    const hasAns = Array.isArray(ans) ? ans.length > 0 : String(ans || '').trim().length > 0;
    if (hasAns && !firstRes) {
      await evaluateOrSubmit(ans);
    }
    if (!isLast) {
      setIdx((i) => Math.min(list.length - 1, i + 1));
    } else {
      const doneCnt = Object.keys(firstResults).length;
      const rightCnt = Object.values(firstResults).filter((r: any) => r?.correct).length;
      message.success(`本轮刷题完成！首次作答统计：已做 ${doneCnt} 题，答对 ${rightCnt} 题`);
      nav('/hall');
    }
  };

  return (
    <div style={{ paddingBottom: 74 }}>
      <div className="kb-flash-card">
        <div className="kb-flash-progress">
          <span style={{ fontWeight: 700, color: '#111827' }}>{data.bankTitle}</span>
          <span>
            <b style={{ color: '#1677ff' }}>{idx + 1}</b> / {list.length}
          </span>
        </div>
        <div className="kb-flash-bar">
          <i style={{ width: `${Math.round(((idx + 1) / list.length) * 100)}%` }} />
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
          <StatusTag kind="questionType" value={cur.type} />
          {cur.kpName && <span className="kb-tag gray">{cur.kpName}</span>}
        </div>

        <div className="kb-flash-stem">{cur.stem}</div>

        {isEssay ? (
          <textarea
            value={typeof selected === 'string' ? selected : ''}
            onChange={(e) => setAnswers((prev) => ({ ...prev, [cur.id]: e.target.value }))}
            placeholder="请输入你的作答要点（点下一题或末题提交后自动核对参考答案）"
            rows={5}
            style={{
              width: '100%',
              borderRadius: 12,
              border: '1.5px solid #e5ebf3',
              background: '#f8fafc',
              padding: 12,
              fontSize: 14.5,
              lineHeight: 1.6,
              outline: 'none'
            }}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {opts.map((o: any) => {
              const chosen = isMulti ? Array.isArray(selected) && selected.includes(o.id) : selected === o.id;
              const judged = firstRes !== undefined && chosen && !checking[cur.id];
              const isGreen = judged && curIsRight === true;
              const isRed = judged && curIsRight === false;
              const shouldShake = isRed && shakeKey.startsWith(`${cur.id}:${o.id}:`);

              let bg = '#fafcff';
              let border = '#e8eef6';
              let letterColor = '#4b5563';
              if (isGreen) {
                bg = '#ecfdf5';
                border = '#10b981';
                letterColor = '#059669';
              } else if (isRed) {
                bg = '#fef2f2';
                border = '#ef4444';
                letterColor = '#dc2626';
              } else if (chosen) {
                bg = '#ebf4ff';
                border = '#1677ff';
                letterColor = '#1677ff';
              }

              return (
                <button
                  key={`${o.id}-${shouldShake ? shakeKey : 'idle'}`}
                  type="button"
                  className={shouldShake ? 'zm-shake' : undefined}
                  onClick={() => pickOption(o.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    padding: '13px 14px',
                    borderRadius: 12,
                    border: `2px solid ${border}`,
                    background: bg,
                    textAlign: 'left',
                    fontSize: 14.5,
                    color: '#111827',
                    cursor: 'pointer'
                  }}
                >
                  <b style={{ color: letterColor, minWidth: 20 }}>{o.id}.</b>
                  <span style={{ flex: 1, lineHeight: 1.5 }}>{o.content}</span>
                </button>
              );
            })}
          </div>
        )}

        {firstRes && (
          <div style={{ marginTop: 14 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '10px 12px',
                borderRadius: 10,
                background: checking[cur.id] ? '#eef4ff' : curIsRight ? '#ecfdf5' : '#fef2f2',
                color: checking[cur.id] ? '#1657d6' : curIsRight ? '#059669' : '#dc2626',
                fontWeight: 700,
                fontSize: 13
              }}
            >
              <span>
                {checking[cur.id] ? (
                  <LoadingOutlined style={{ marginRight: 6 }} />
                ) : curIsRight ? (
                  <CheckCircleFilled style={{ marginRight: 6 }} />
                ) : (
                  <CloseCircleFilled style={{ marginRight: 6 }} />
                )}
                {checking[cur.id]
                  ? '正在向服务器核对作答…'
                  : curIsRight
                    ? firstRes.correct
                      ? '回答正确'
                      : '重选正确（首次答错已计入错题本）'
                    : '回答有误，首次作答已计入题库错题'}
              </span>
            </div>
            <div className="m-analysis" style={{ marginTop: 10 }}>
              <div>
                <b style={{ color: '#1677ff' }}>参考答案：</b>
                {Array.isArray(firstRes.answer) ? firstRes.answer.join('、') : firstRes.answer === 'T' ? '正确' : firstRes.answer === 'F' ? '错误' : String(firstRes.answer || '')}
              </div>
              <div style={{ marginTop: 4 }}>
                <b>解析要点：</b>
                {firstRes.analysis || '暂无解析'}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 超星学习通式底部三段对称操作条 */}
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
          display: 'grid',
          gridTemplateColumns: '1fr auto 1fr',
          gap: 10,
          alignItems: 'center',
          zIndex: 25
        }}
      >
        <button
          type="button"
          disabled={idx === 0}
          onClick={() => setIdx((i) => Math.max(0, i - 1))}
          className="kb-pill-btn gray"
          style={{ height: 42, justifyContent: 'center', fontSize: 14, opacity: idx === 0 ? 0.45 : 1 }}
        >
          <LeftOutlined />
          <span>上一题</span>
        </button>

        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            border: 'none',
            background: '#f5f7fa',
            borderRadius: 10,
            padding: '5px 12px',
            color: '#4b5563',
            fontSize: 12,
            fontWeight: 700,
            cursor: 'pointer'
          }}
        >
          <AppstoreOutlined style={{ fontSize: 16, color: '#1677ff', marginBottom: 1 }} />
          <span>
            答题卡 {idx + 1}/{list.length}
          </span>
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={handleNextOrSubmit}
          className="kb-pill-btn pri"
          style={{ height: 42, justifyContent: 'center', fontSize: 14 }}
        >
          <span>{isLast ? '提交' : '下一题'}</span>
          {!isLast && <RightOutlined />}
        </button>
      </div>

      <Drawer
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        placement="bottom"
        height="58vh"
        title={`答题卡（已做 ${Object.keys(firstResults).length}/${list.length} 题）`}
        styles={{ body: { padding: '14px 16px 24px' } }}
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 10 }}>
          {list.map((q, i) => {
            const res = firstResults[q.id];
            const isCur = i === idx;
            let bg = '#f5f7fa';
            let color = '#4b5563';
            let border = '#e5ebf3';
            if (res) {
              bg = res.correct ? '#ecfdf5' : '#fef2f2';
              color = res.correct ? '#059669' : '#dc2626';
              border = res.correct ? '#10b981' : '#ef4444';
            }
            if (isCur) {
              border = '#1677ff';
              if (!res) {
                bg = '#ebf4ff';
                color = '#1677ff';
              }
            }
            return (
              <button
                key={q.id}
                type="button"
                onClick={() => {
                  setIdx(i);
                  setSheetOpen(false);
                }}
                style={{
                  height: 40,
                  borderRadius: 10,
                  border: `1.5px solid ${border}`,
                  background: bg,
                  color,
                  fontSize: 13.5,
                  fontWeight: 700,
                  cursor: 'pointer'
                }}
              >
                {i + 1}
              </button>
            );
          })}
        </div>
      </Drawer>
    </div>
  );
}
