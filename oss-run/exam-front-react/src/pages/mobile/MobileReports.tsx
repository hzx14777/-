/**
 * 学员端：历史评分报告列表
 * - 数据来自服务端真实答卷记录（/api/v1/records）
 * - 极简清单：标题 + 右侧状态（待确认 / 得分），底部时间与文字入口
 * - 待确认的评分阶段在右侧状态下方用一句短说明承载，不再每卡重复整段提示
 * - 不使用彩色告警块、堆叠标签与实心按钮；蓝色仅用于可点击入口，琥珀色仅用于待确认/未及格文字
 * - 加载骨架、失败重试卡片、空态带「去考试」引导
 */
import { useCallback, useEffect, useState } from 'react';
import { RightOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDateTime, formatScore, formatSeconds } from '../../utils/format';
import PageError from '../../components/PageError';
import PageEmpty from '../../components/PageEmpty';

type LoadState = 'loading' | 'ok' | 'error';

/** 标题拆成「主标题 / 补充说明」：A · B · C → 主 A · B、副 C；不足三段保持原样 */
function splitTitle(raw: string): { main: string; sub: string } {
  const parts = String(raw || '')
    .split(' · ')
    .map((x) => x.trim())
    .filter(Boolean);
  if (parts.length >= 3) {
    return { main: parts.slice(0, -1).join(' · '), sub: parts[parts.length - 1] };
  }
  return { main: parts.join(' · ') || '历史考试', sub: '' };
}

/** 评分中的阶段短说明（列表只占一行；有 AI 参考分时优先显示参考分） */
const PENDING_STAGE: Record<string, string> = {
  ai_grading: 'AI 评分中，请稍候',
  ai_done: '评分完成，生成成绩中',
  ai_partial: '部分按初评计分',
  ai_failed: '按初评生成成绩',
  pending_teacher: '评分处理中',
};

function ReportSkeleton() {
  return (
    <>
      {[0, 1, 2].map((i) => (
        <div className="m-rp-card" key={i} aria-hidden="true">
          <div className="m-rp-head">
            <div className="m-rp-title-wrap">
              <div className="m-rp-sk-title" />
              <div className="m-rp-sk-sub" />
            </div>
            <div className="m-rp-sk-side" />
          </div>
          <div className="m-rp-foot">
            <div className="m-rp-sk-time" />
            <div className="m-rp-sk-link" />
          </div>
        </div>
      ))}
      <span className="sr-only" role="status">
        正在加载历史评分报告…
      </span>
    </>
  );
}

export default function MobileReports() {
  const nav = useNavigate();
  const [reports, setReports] = useState<any[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setState('loading');
    endpoints
      .records(1, 50)
      .then((r: any) => {
        if (!alive) return;
        const items = Array.isArray(r?.items) ? r.items : [];
        setReports(items.filter((x: any) => x && x.status !== 'answering'));
        setState('ok');
      })
      .catch(() => {
        if (alive) setState('error');
      });
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  const retry = useCallback(() => setReloadKey((k) => k + 1), []);

  /* 服务端实时同步：本人交卷 / AI 评分完成 / 阅卷确认 → 历史评分报告自动刷新 */
  useSyncRefresh(['exam.submitted', 'exam.graded', 'exam.ai_scored'], retry);

  if (state === 'loading') return <ReportSkeleton />;

  if (state === 'error') {
    return (
      <div className="m-card" style={{ padding: '14px 12px' }}>
        <PageError
          title="历史评分报告加载失败"
          description="请检查网络连接后重试；已提交的答卷不会丢失"
          onRetry={retry}
          style={{ marginBottom: 0 }}
        />
      </div>
    );
  }

  if (reports.length === 0) {
    return (
      <div className="m-card" style={{ padding: '24px 14px' }}>
        <PageEmpty
          description="还没有评分报告，完成一场考试后会出现在这里"
          action={
            <button type="button" className="kb-pill-btn pri" onClick={() => nav('/hall')}>
              去考试
            </button>
          }
        />
      </div>
    );
  }

  return (
    <>
      {reports.map((r) => {
        const rep = r.report || {};
        const final = rep.graded === true;
        const failed = final && rep.passed === false;
        const canView = r.canViewReport === true;
        const rank = final && r.rank != null ? r.rank : null;
        const hasBeat = final && r.beatPercent != null;
        const wrongCount = rep.wrongCount ?? r.wrongCount ?? 0;
        const title = r.examTitle || r.paperTitle || '历史考试';
        const { main, sub } = splitTitle(title);
        const aiRef = !final && rep.aiReference && rep.aiReference.totalScore != null ? rep.aiReference : null;
        const verdict = rep.verdict || 'AI 评分中';
        const pendingSub = aiRef
          ? `AI 参考 ${formatScore(aiRef.totalScore)} 分`
          : PENDING_STAGE[String(rep.state || '')] || '评分处理中';
        const open = () => {
          if (canView) nav(`/result/${r.attemptId}`);
        };

        const facts: string[] = [];
        if (final) {
          if (rank != null) facts.push(`第 ${rank} 名`);
          if (hasBeat) facts.push(`超过 ${r.beatPercent}% 同学`);
          facts.push(`错题 ${wrongCount} 道`);
        }

        return (
          <article key={r.attemptId} className={`m-rp-card${canView ? ' is-clickable' : ''}`} onClick={open}>
            <div className="m-rp-head">
              <div className="m-rp-title-wrap">
                <h4 className="m-rp-title">{main}</h4>
                {sub && <div className="m-rp-subtitle">{sub}</div>}
              </div>
              <div className="m-rp-side">
                {final ? (
                  <>
                    <div className="m-rp-score">
                      <b>{formatScore(r.score)}</b>
                      <span>分</span>
                    </div>
                    {failed && <div className="m-rp-flag">未及格</div>}
                  </>
                ) : (
                  <>
                    <span className="m-rp-status-t">{verdict}</span>
                    <span className="m-rp-side-sub">{pendingSub}</span>
                  </>
                )}
              </div>
            </div>

            {final && facts.length > 0 && (
              <div className="m-rp-facts">
                {facts.map((f, i) => (
                  <span key={f} className={i === 0 && rank != null ? 'is-strong' : undefined}>
                    {f}
                  </span>
                ))}
              </div>
            )}
            <div className="m-rp-foot">
              <span className="m-rp-time">
                提交于 {formatDateTime(r.submittedAt)}
                {final && r.durationSec ? ` · 用时 ${formatSeconds(r.durationSec)}` : ''}
                {!final ? ` · 错题 ${wrongCount} 道` : ''}
              </span>
              {canView ? (
                <button
                  type="button"
                  className="m-rp-link"
                  aria-label={`${final ? '查看评分报告' : '查看批改进度'}：${title}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    open();
                  }}
                >
                  <span>{final ? '查看评分报告' : '查看批改进度'}</span>
                  <RightOutlined aria-hidden="true" />
                </button>
              ) : (
                <span className="m-rp-locked">暂未开放</span>
              )}
            </div>
          </article>
        );
      })}
    </>
  );
}
