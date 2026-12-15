/**
 * 学员端：错题单题步进式重做页
 * - 只高亮用户当前点选的一个选项（红框或绿框），允许反复重选，仅以第一次提交计入状态
 * - 选错动态震动 + 手机震动提醒
 * - 超星学习通式底部三段对称栏：上一题 | 答题卡 | 下一题/提交
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Drawer } from 'antd';
import {
  AppstoreOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  LeftOutlined,
  RightOutlined
} from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import { StatusTag } from '../../components';

function isAnswerEqual(userAns: any, stdAns: any): boolean {
  if (Array.isArray(stdAns)) {
    const a = Array.isArray(userAns) ? [...userAns].sort().join(',') : String(userAns || '');
    const b = [...stdAns].sort().join(',');
    return a === b;
  }
  return String(userAns || '').trim().toUpperCase() === String(stdAns || '').trim().toUpperCase();
}

export default function MobileWrongPractice() {
  const nav = useNavigate();
  const loc = useLocation();
  const { message } = AntApp.useApp();

  const params = new URLSearchParams(loc.search);
  const sourceType = params.get('sourceType') || 'bank';
  const groupTitle = params.get('title') || '';

  const [list, setList] = useState<any[] | null>(null);
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState<Record<string, any>>({});
  const [firstResults, setFirstResults] = useState<Record<string, any>>({});
  const [latestCorrect, setLatestCorrect] = useState<Record<string, boolean>>({});
  const [shakeKey, setShakeKey] = useState<string>('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    endpoints
      .v2WrongRewrites()
      .then((r: any) => {
        const items = (r?.items || []).filter((x: any) => {
          if ((x.sourceType || 'bank') !== sourceType) return false;
          if (groupTitle && x.sourceTitle !== groupTitle) return false;
          return true;
        });
        setList(items);
        setIdx(0);
      })
      .catch(() => setList([]));
  }, [sourceType, groupTitle]);

  if (!list) return <PageLoading tip="正在加载错题…" minHeight={280} />;
  if (!list.length) {
    return (
      <div className="m-card" style={{ padding: '28px 16px' }}>
        <PageEmpty description="该分组下暂无错题" />
      </div>
    );
  }

  const cur = list[Math.min(idx, list.length - 1)];
  const isLast = idx === list.length - 1;
  const isMulti = cur.type === 'multiple';
  const isEssay = cur.type === 'essay' || cur.type === 'short';
  const selected = answers[cur.qid];
  const firstRes = firstResults[cur.qid];
  const curIsRight = latestCorrect[cur.qid];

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
    setShakeKey(`${cur.qid}:${optId}:${Date.now()}`);
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(120);
      } catch {
        /* 忽略 */
      }
    }
  };

  const evaluateOrSubmit = async (ans: any, optForShake = '') => {
    const hasAns = Array.isArray(ans) ? ans.length > 0 : String(ans || '').trim().length > 0;
    if (!hasAns) return;
    if (!firstRes) {
      setBusy(true);
      try {
        const r = await endpoints.v2SubmitWrongRewrite(cur.qid, ans);
        setFirstResults((prev) => ({ ...prev, [cur.qid]: r }));
        setLatestCorrect((prev) => ({ ...prev, [cur.qid]: !!r.correct }));
        if (!r.correct) triggerWrongShake(optForShake);
      } finally {
        setBusy(false);
      }
      return;
    }
    const okNow = isEssay ? String(ans || '').trim().length >= 10 : isAnswerEqual(ans, firstRes.answer);
    setLatestCorrect((prev) => ({ ...prev, [cur.qid]: okNow }));
    if (!okNow) triggerWrongShake(optForShake);
  };

  const pickOption = async (optId: string) => {
    if (isMulti) {
      const arr: string[] = Array.isArray(selected) ? [...selected] : [];
      const next = arr.includes(optId) ? arr.filter((x) => x !== optId) : [...arr, optId].sort();
      setAnswers((prev) => ({ ...prev, [cur.qid]: next }));
      if (firstRes && next.length > 0) {
        const okNow = isAnswerEqual(next, firstRes.answer);
        setLatestCorrect((prev) => ({ ...prev, [cur.qid]: okNow }));
        if (!okNow) triggerWrongShake(optId);
      }
    } else {
      setAnswers((prev) => ({ ...prev, [cur.qid]: optId }));
      await evaluateOrSubmit(optId, optId);
    }
  };

  const handleNextOrSubmit = async () => {
    const ans = answers[cur.qid];
    const hasAns = Array.isArray(ans) ? ans.length > 0 : String(ans || '').trim().length > 0;
    if (hasAns && !firstRes) {
      await evaluateOrSubmit(ans);
    }
    if (!isLast) {
      setIdx((i) => Math.min(list.length - 1, i + 1));
    } else {
      message.success('本组错题重写已完成');
      nav('/wrong');
    }
  };

  return (
    <div style={{ paddingBottom: 74 }}>
      <div className="kb-flash-card">
        <div className="kb-flash-progress">
          <span style={{ fontWeight: 700, color: '#111827' }}>{groupTitle || '错题重写'}</span>
          <span>
            <b style={{ color: '#1677ff' }}>{idx + 1}</b> / {list.length}
          </span>
        </div>
        <div className="kb-flash-bar">
          <i style={{ width: `${Math.round(((idx + 1) / list.length) * 100)}%` }} />
        </div>

        <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
          <StatusTag kind="questionType" value={cur.type} />
          {cur.rewriteStatus === 'overdue' && <span className="kb-tag red">已逾期</span>}
        </div>

        <div className="kb-flash-stem">{cur.stem}</div>

        {isEssay ? (
          <textarea
            rows={4}
            value={typeof selected === 'string' ? selected : ''}
            onChange={(e) => setAnswers((prev) => ({ ...prev, [cur.qid]: e.target.value }))}
            placeholder="请重新作答本题核心要点…"
            style={{ width: '100%', borderRadius: 12, border: '1.5px solid #e5ebf3', background: '#f8fafc', padding: 12, fontSize: 14 }}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {opts.map((o: any) => {
              const chosen = isMulti ? Array.isArray(selected) && selected.includes(o.id) : selected === o.id;
              const judged = firstRes !== undefined && chosen;
              const isGreen = judged && curIsRight === true;
              const isRed = judged && curIsRight === false;
              const shouldShake = isRed && shakeKey.startsWith(`${cur.qid}:${o.id}:`);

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
                padding: '10px 12px',
                borderRadius: 10,
                background: curIsRight ? '#ecfdf5' : '#fef2f2',
                color: curIsRight ? '#059669' : '#dc2626',
                fontWeight: 700,
                fontSize: 13
              }}
            >
              {curIsRight ? <CheckCircleFilled style={{ marginRight: 6 }} /> : <CloseCircleFilled style={{ marginRight: 6 }} />}
              {curIsRight ? '作答正确！' : '作答有误，请对照解析巩固'}
            </div>
            <div className="m-analysis" style={{ marginTop: 10 }}>
              <div>
                <b style={{ color: '#1677ff' }}>参考答案：</b>
                {Array.isArray(firstRes.answer) ? firstRes.answer.join('、') : firstRes.answer === 'T' ? '正确' : firstRes.answer === 'F' ? '错误' : String(firstRes.answer || '')}
              </div>
              <div style={{ marginTop: 4 }}>{firstRes.analysis}</div>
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
            fontSize: 11,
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
        height="50vh"
        title={`错题答题卡（${idx + 1}/${list.length}）`}
        styles={{ body: { padding: '14px 16px 24px' } }}
      >
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 10 }}>
          {list.map((q, i) => {
            const res = firstResults[q.qid];
            const isCur = i === idx;
            return (
              <button
                key={q.qid}
                type="button"
                onClick={() => {
                  setIdx(i);
                  setSheetOpen(false);
                }}
                style={{
                  height: 40,
                  borderRadius: 10,
                  border: `1.5px solid ${isCur ? '#1677ff' : res ? (res.correct ? '#10b981' : '#ef4444') : '#e5ebf3'}`,
                  background: res ? (res.correct ? '#ecfdf5' : '#fef2f2') : isCur ? '#ebf4ff' : '#f5f7fa',
                  color: res ? (res.correct ? '#059669' : '#dc2626') : isCur ? '#1677ff' : '#4b5563',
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
