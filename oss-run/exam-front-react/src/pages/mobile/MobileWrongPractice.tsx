/**
 * 学员端：错题单题步进式重做页
 * - 只高亮用户当前点选的一个选项（红框或绿框），允许反复重选，仅以第一次提交计入状态
 * - 选错动态震动 + 手机震动提醒
 * - 超星学习通式底部三段对称栏：上一题 | 答题卡 | 下一题/提交
 * - 提交强校验：每道错题都必须填写答案，全部完成后才允许提交；
 *   若存在未作答题（包括通过答题卡直接跳转到最后一题后点提交），阻止提交、提示剩余数量并定位到第一道未作答题
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp, Drawer } from 'antd';
import {
  AppstoreOutlined,
  CheckCircleFilled,
  CloseCircleFilled,
  LeftOutlined,
  LoadingOutlined,
  RightOutlined
} from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import { StatusTag } from '../../components';

/** 错题记录唯一键：优先使用记录 id，兼容旧数据退化为 qid */
function itemKey(item: any): string {
  return String(item?.id || item?.qid || '');
}

/** 单题「已填写答案」判定：选择题需选中至少一项，文本题需去空格后非空 */
function isAnsweredValue(v: any): boolean {
  if (Array.isArray(v)) return v.some((x) => String(x ?? '').trim().length > 0);
  return String(v ?? '').trim().length > 0;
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
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const [firstResults, setFirstResults] = useState<Record<string, any>>({});
  const [latestCorrect, setLatestCorrect] = useState<Record<string, boolean>>({});
  const [checking, setChecking] = useState<Record<string, boolean>>({});
  const [shakeKey, setShakeKey] = useState<string>('');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const submittingRef = useRef(false);
  /** 是否已触发过「未完成阻止提交」提示（用于展示顶部常驻提示条） */
  const [blocked, setBlocked] = useState(false);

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
        setAnswers({});
        answersRef.current = {};
        setFirstResults({});
        setLatestCorrect({});
        setBlocked(false);
        setSheetOpen(false);
      })
      .catch(() => setList([]));
  }, [sourceType, groupTitle]);

  /** 未作答错题键列表（实时随作答状态更新） */
  const unansweredKeys = useMemo(
    () => (list || []).map(itemKey).filter((k) => !isAnsweredValue(answers[k])),
    [list, answers]
  );
  const unansweredCount = unansweredKeys.length;
  const firstUnansweredIdx = useMemo(() => {
    if (!list) return -1;
    return list.findIndex((q) => !isAnsweredValue(answers[itemKey(q)]));
  }, [list, answers]);
  const answeredCount = (list?.length || 0) - unansweredCount;
  const showBlocked = blocked && unansweredCount > 0;

  const scrollTop = () => {
    try {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch {
      /* 忽略不支持的滚动行为 */
    }
  };

  if (!list) return <PageLoading tip="正在加载错题…" minHeight={280} />;
  if (!list.length) {
    return (
      <div className="m-card" style={{ padding: '28px 16px' }}>
        <PageEmpty description="该分组下暂无错题" />
      </div>
    );
  }

  const cur = list[Math.min(idx, list.length - 1)];
  const curKey = itemKey(cur);
  const isLast = idx === list.length - 1;
  const isMulti = cur.type === 'multiple';
  const isEssay = cur.type === 'essay' || cur.type === 'short';
  const isText = isEssay || cur.type === 'blank';
  const selected = answers[curKey];
  const firstRes = firstResults[curKey];
  const curIsRight = latestCorrect[curKey];

  const opts: any[] =
    cur.options && cur.options.length
      ? cur.options
      : cur.type === 'judge'
        ? [
            { id: 'T', content: '正确' },
            { id: 'F', content: '错误' }
          ]
        : [];

  const triggerWrongShake = (qid: string, optId: string) => {
    setShakeKey(`${qid}:${optId}:${Date.now()}`);
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(120);
      } catch {
        /* 忽略 */
      }
    }
  };

  const submitFirst = async (item: any, key: string, ans: any) => {
    const r = await endpoints.v2SubmitWrongRewrite(item.qid, ans, {
      recordId: item.id,
      sourceType: item.sourceType,
      sourceTitle: item.sourceTitle
    });
    setFirstResults((prev) => ({ ...prev, [key]: r }));
    setLatestCorrect((prev) => ({ ...prev, [key]: !!r.correct }));
    return r;
  };

  /** 重选后的判定只向服务端请求，客户端不保存正确答案、不本地比对 */
  const checkAnswer = async (item: any, key: string, ans: any, optForShake = '') => {
    setChecking((prev) => ({ ...prev, [key]: true }));
    try {
      const r = await endpoints.v2SubmitWrongRewrite(item.qid, ans, {
        recordId: item.id,
        sourceType: item.sourceType,
        sourceTitle: item.sourceTitle,
        checkOnly: true
      });
      setLatestCorrect((prev) => ({ ...prev, [key]: !!r.correct }));
      if (!r.correct && optForShake) triggerWrongShake(item.qid, optForShake);
    } catch {
      /* 判定失败时保留上一次服务端结果，不本地推断正确与否 */
    } finally {
      setChecking((prev) => ({ ...prev, [key]: false }));
    }
  };

  const evaluateOrSubmit = async (item: any, key: string, ans: any, optForShake = '') => {
    if (!isAnsweredValue(ans)) return;
    const existing = firstResults[key];
    if (!existing) {
      setBusy(true);
      try {
        const r = await submitFirst(item, key, ans);
        if (!r.correct && optForShake) triggerWrongShake(item.qid, optForShake);
      } finally {
        setBusy(false);
      }
      return;
    }
    /* 后续重选只做服务端核对，不重复写错题状态 */
    await checkAnswer(item, key, ans, optForShake);
  };

  const pickOption = async (optId: string) => {
    if (isMulti) {
      const arr: string[] = Array.isArray(selected) ? [...selected] : [];
      const next = arr.includes(optId) ? arr.filter((x) => x !== optId) : [...arr, optId].sort();
      setAnswers((prev) => ({ ...prev, [curKey]: next }));
      if (firstRes && next.length > 0) await checkAnswer(cur, curKey, next, optId);
    } else {
      setAnswers((prev) => ({ ...prev, [curKey]: optId }));
      await evaluateOrSubmit(cur, curKey, optId, optId);
    }
  };

  /** 定位到第一道未作答错题，并给出统一移动端提示 */
  const blockAndLocateFirstUnanswered = (): boolean => {
    if (!list) return false;
    const latestAnswers = answersRef.current;
    const firstIdx = list.findIndex((q) => !isAnsweredValue(latestAnswers[itemKey(q)]));
    if (firstIdx < 0) return false;
    const remain = list.filter((q) => !isAnsweredValue(latestAnswers[itemKey(q)])).length;
    setBlocked(true);
    setSheetOpen(false);
    setIdx(firstIdx);
    message.warning({
      key: 'wrong-practice-unfinished',
      content: `还有 ${remain} 道错题未完成，已定位到第 ${firstIdx + 1} 题`,
      duration: 3
    });
    scrollTop();
    return true;
  };

  /** 全量校验 + 提交：逐一确认每道错题已填写，全部完成才落库并返回错题本 */
  const handleSubmitAll = async () => {
    if (submittingRef.current) return;
    if (blockAndLocateFirstUnanswered()) return;

    submittingRef.current = true;
    setBusy(true);
    try {
      const results: Record<string, any> = { ...firstResults };
      for (const item of list) {
        const key = itemKey(item);
        const ans = answersRef.current[key];
        if (!isAnsweredValue(ans)) {
          /* 防御性二次校验：异步过程中仍存在未作答题，继续阻止提交 */
          blockAndLocateFirstUnanswered();
          return;
        }
        if (!results[key]) {
          const r = await endpoints.v2SubmitWrongRewrite(item.qid, ans, {
            recordId: item.id,
            sourceType: item.sourceType,
            sourceTitle: item.sourceTitle
          });
          results[key] = r;
          setFirstResults((prev) => ({ ...prev, [key]: r }));
          setLatestCorrect((prev) => ({ ...prev, [key]: !!r.correct }));
        }
      }
      setBlocked(false);
      message.success('本组错题重写已完成');
      nav('/wrong');
    } catch (e: any) {
      message.error(e?.message || '提交失败，请稍后重试');
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  };

  /** 底部右侧按钮：非最后一题只切换题目；最后一题为「提交」，必须先通过全量校验 */
  const handleNextOrSubmit = async () => {
    if (busy) return;
    if (!isLast) {
      const ans = answersRef.current[curKey];
      if (isAnsweredValue(ans) && !firstRes) {
        await evaluateOrSubmit(cur, curKey, ans);
      }
      setIdx((i) => Math.min(list.length - 1, i + 1));
      scrollTop();
      return;
    }
    await handleSubmitAll();
  };

  /** 上一题 / 下一题 / 答题卡跳转统一走这里，仅切换题号，不触发提交 */
  const goTo = (i: number) => {
    if (i < 0 || i >= list.length) return;
    setSheetOpen(false);
    setIdx(i);
    scrollTop();
  };

  return (
    <div style={{ paddingBottom: 74 }}>
      {showBlocked && (
        <div
          role="alert"
          aria-live="assertive"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            marginBottom: 10,
            padding: '9px 12px',
            borderRadius: 10,
            background: '#fff7ed',
            border: '1px solid #fdba74',
            color: '#c2410c',
            fontSize: 13,
            fontWeight: 700,
            lineHeight: 1.5
          }}
        >
          <CloseCircleFilled style={{ color: '#ea580c', fontSize: 15, flex: '0 0 auto' }} />
          <span>
            还有 {unansweredCount} 道错题未完成，请全部作答后再提交
          </span>
        </div>
      )}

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

        {isText ? (
          <textarea
            rows={isEssay ? 4 : 2}
            value={typeof selected === 'string' ? selected : ''}
            onChange={(e) => setAnswers((prev) => ({ ...prev, [curKey]: e.target.value }))}
            placeholder={isEssay ? '请重新作答本题核心要点…' : '请填写答案…'}
            style={{ width: '100%', borderRadius: 12, border: '1.5px solid #e5ebf3', background: '#f8fafc', padding: 12, fontSize: 14 }}
          />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {opts.map((o: any) => {
              const chosen = isMulti ? Array.isArray(selected) && selected.includes(o.id) : selected === o.id;
              const judged = firstRes !== undefined && chosen && !checking[curKey];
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
                background: checking[curKey] ? '#eef4ff' : curIsRight ? '#ecfdf5' : '#fef2f2',
                color: checking[curKey] ? '#1657d6' : curIsRight ? '#059669' : '#dc2626',
                fontWeight: 700,
                fontSize: 13
              }}
            >
              {checking[curKey] ? (
                <LoadingOutlined style={{ marginRight: 6 }} />
              ) : curIsRight ? (
                <CheckCircleFilled style={{ marginRight: 6 }} />
              ) : (
                <CloseCircleFilled style={{ marginRight: 6 }} />
              )}
              {checking[curKey] ? '正在向服务器核对作答…' : curIsRight ? '作答正确！' : '作答有误，请对照解析巩固'}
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
          disabled={idx === 0 || busy}
          onClick={() => goTo(idx - 1)}
          className="kb-pill-btn gray"
          style={{ height: 42, justifyContent: 'center', fontSize: 14, opacity: idx === 0 || busy ? 0.45 : 1 }}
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
          style={{ height: 42, justifyContent: 'center', fontSize: 14, opacity: busy ? 0.6 : 1 }}
        >
          <span>{isLast ? '提交' : '下一题'}</span>
          {!isLast && <RightOutlined />}
        </button>
      </div>

      <Drawer
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        placement="bottom"
        height="56vh"
        title={`错题答题卡（已答 ${answeredCount}/${list.length}）`}
        styles={{ body: { padding: '14px 16px 24px' } }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12, fontSize: 12, color: '#6b7280' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <i style={{ width: 10, height: 10, borderRadius: 3, background: '#1677ff', display: 'inline-block' }} />
            当前
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <i style={{ width: 10, height: 10, borderRadius: 3, background: '#bfdbfe', display: 'inline-block' }} />
            已答
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <i style={{ width: 10, height: 10, borderRadius: 3, background: '#fed7aa', display: 'inline-block' }} />
            未答
          </span>
          <span style={{ marginLeft: 'auto', fontWeight: 700, color: unansweredCount > 0 ? '#c2410c' : '#059669' }}>
            已答 {answeredCount} / 未答 {unansweredCount}
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: 10 }}>
          {list.map((q, i) => {
            const key = itemKey(q);
            const res = firstResults[key];
            const answered = isAnsweredValue(answers[key]);
            const isCur = i === idx;
            const isFirstUnanswered = showBlocked && i === firstUnansweredIdx;
            let border = '1.5px solid #e5ebf3';
            let background = '#f5f7fa';
            let color = '#4b5563';
            if (isFirstUnanswered) {
              border = '2px solid #f97316';
              background = '#fff7ed';
              color = '#c2410c';
            } else if (res) {
              border = `1.5px solid ${res.correct ? '#10b981' : '#ef4444'}`;
              background = res.correct ? '#ecfdf5' : '#fef2f2';
              color = res.correct ? '#059669' : '#dc2626';
            } else if (isCur) {
              border = '1.5px solid #1677ff';
              background = '#ebf4ff';
              color = '#1677ff';
            } else if (!answered) {
              border = '1.5px dashed #fdba74';
              background = '#fffaf5';
              color = '#c2410c';
            } else {
              border = '1.5px solid #bfdbfe';
              background = '#ebf4ff';
              color = '#1677ff';
            }
            return (
              <button
                key={key}
                type="button"
                aria-label={`第${i + 1}题${answered ? '已答' : '未答'}`}
                onClick={() => goTo(i)}
                style={{
                  position: 'relative',
                  height: 40,
                  borderRadius: 10,
                  border,
                  background,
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
        {showBlocked && (
          <div style={{ marginTop: 14, padding: '9px 12px', borderRadius: 10, background: '#fff7ed', color: '#c2410c', fontSize: 12.5, fontWeight: 700 }}>
            还有 {unansweredCount} 道错题未完成，请先完成橙色标记的题目
          </div>
        )}
      </Drawer>
    </div>
  );
}
