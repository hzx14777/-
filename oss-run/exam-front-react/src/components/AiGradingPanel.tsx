/**
 * 主观题 AI 评分报告面板
 *
 * - 评分中：展示进度并提示自动刷新
 * - 评分失败/部分失败：展示失败原因，已完成题目的反馈照常展示
 * - 已完成：逐题展示服务端下发的 AI 得分、扣分原因、评语、改进建议
 * - 不展示评分要点、权重、命中清单、置信度等内部评分规则/元数据
 * 仅用于成绩单（结果接口已完成本人/教师权限校验）；本组件不发起任何请求，也不计算分数。
 */
import { ExclamationCircleFilled, LoadingOutlined, RobotOutlined } from '@ant-design/icons';
import Section from './Section';
import { formatScore } from '../utils/format';

interface Props {
  attempt: any;
  mobile?: boolean;
}

interface EssayDetail {
  qid?: string;
  type?: string;
  stem?: string;
  score?: number;
  awarded?: number;
  myAnswer?: any;
  ai?: any;
  aiGradingError?: { code?: string; message?: string } | null;
  review?: { comment?: string; score?: number } | null;
}

const tagBase: any = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 8px',
  borderRadius: 999,
  fontSize: 11,
  fontWeight: 600,
  background: '#eef4ff',
  color: '#1657d6',
  lineHeight: 1.5
};

function answerText(raw: any): string {
  if (raw === null || raw === undefined || raw === '') return '未作答';
  if (Array.isArray(raw)) return raw.map((x) => String(x)).join('、') || '未作答';
  return String(raw);
}

function EssayFeedback({
  detail,
  index,
  graded,
  status,
  mobile
}: {
  detail: EssayDetail;
  index: number;
  graded: boolean;
  status: string;
  mobile: boolean;
}) {
  const ai = detail.ai || {};
  const hasAi = ai.source === 'deepseek' || ai.source === 'blank';
  const full = Number(detail.score || 0);
  const awarded = Number(detail.awarded || 0);
  const aiScore = ai.score !== undefined && ai.score !== null ? Number(ai.score) : awarded;
  const inProgress = status === 'pending' || status === 'grading';
  const reasons: string[] = Array.isArray(ai.deductionReasons) ? ai.deductionReasons.filter(Boolean) : [];
  const suggestions: string[] = Array.isArray(ai.suggestions) ? ai.suggestions.filter(Boolean) : [];

  let scoreLabel = 'AI 评分未完成';
  if (hasAi) {
    scoreLabel = `AI 评分 ${formatScore(aiScore)} / ${formatScore(full)}`;
    if (graded) {
      scoreLabel = `最终得分 ${formatScore(awarded)} / ${formatScore(full)}`;
      if (aiScore !== awarded) scoreLabel += `（AI 建议 ${formatScore(aiScore)}）`;
    }
  } else if (graded) {
    scoreLabel = `最终得分 ${formatScore(awarded)} / ${formatScore(full)}`;
  } else if (inProgress) {
    scoreLabel = 'AI 评分中…';
  }

  return (
    <section
      style={{
        border: '1px solid #e5edf8',
        background: '#fbfdff',
        borderRadius: 12,
        padding: mobile ? '12px 12px' : '14px 16px',
        marginTop: 10
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <b style={{ fontSize: 13.5, color: '#0f172a' }}>第 {index + 1} 题</b>
        <span style={tagBase}>{hasAi ? (ai.source === 'blank' ? 'AI 评分 · 未作答' : 'AI 评分') : graded ? '初评计分' : '待评分'}</span>
        <span style={{ marginLeft: 'auto', fontSize: 13, fontWeight: 700, color: hasAi || graded ? '#1657d6' : '#64748b' }}>
          {scoreLabel}
        </span>
      </div>

      <div style={{ fontSize: 13.5, lineHeight: 1.65, color: '#1f2937', marginBottom: 8 }}>{detail.stem || '（题干缺失）'}</div>

      <div style={{ fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 4 }}>我的作答</div>
      <div
        style={{
          fontSize: 13,
          lineHeight: 1.75,
          color: '#334155',
          background: '#f8fafc',
          border: '1px solid #eef2f7',
          borderRadius: 9,
          padding: '8px 10px',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          marginBottom: 10
        }}
      >
        {answerText(detail.myAnswer)}
      </div>

      {hasAi ? (
        <>
          <div style={{ marginBottom: 10 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 4 }}>扣分原因</div>
            {reasons.length > 0 ? (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.75, color: '#475569' }}>
                {reasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            ) : (
              <div style={{ fontSize: 12.5, color: '#64748b' }}>未发现扣分点。</div>
            )}
          </div>

          {ai.comment && (
            <div style={{ marginBottom: 10, background: '#eff6ff', color: '#1e3a8a', borderRadius: 9, padding: '8px 10px', fontSize: 12.5, lineHeight: 1.75 }}>
              <b>AI 评语：</b>
              {ai.comment}
            </div>
          )}

          {suggestions.length > 0 && (
            <div style={{ marginBottom: 4 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: '#64748b', marginBottom: 4 }}>改进建议</div>
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.75, color: '#475569' }}>
                {suggestions.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            </div>
          )}

        </>
      ) : (
        <div
          style={{
            background: inProgress ? '#f8fafc' : '#fff7ed',
            color: inProgress ? '#64748b' : '#9a3412',
            borderRadius: 9,
            padding: '8px 10px',
            fontSize: 12.5,
            lineHeight: 1.75
          }}
        >
          {inProgress
            ? 'AI 正在评分中，页面会自动刷新。'
            : graded
              ? '该题未获得 AI 评分，最终得分以教师评分为准。'
              : `该题未获得 AI 评分，待教师人工评分。${detail.aiGradingError && detail.aiGradingError.message ? `（${detail.aiGradingError.message}）` : ''}`}
        </div>
      )}

      {detail.review && detail.review.comment && (
        <div style={{ marginTop: 8, background: '#f8fafc', borderRadius: 9, padding: '8px 10px', fontSize: 12.5, lineHeight: 1.75, color: '#475569' }}>
          <b>教师评语：</b>
          {detail.review.comment}
        </div>
      )}
    </section>
  );
}

export default function AiGradingPanel({ attempt, mobile = false }: Props) {
  if (!attempt) return null;
  const essays: EssayDetail[] = (attempt.details || []).filter((d: any) => d && d.type === 'essay');
  if (!essays.length) return null;
  const g = attempt.aiGrading || {};
  const status = g.status || 'none';
  const graded = attempt.status === 'graded';
  const hasAnyAi = essays.some((e) => e.ai && (e.ai.source === 'deepseek' || e.ai.source === 'blank'));
  if (!hasAnyAi && !['pending', 'grading', 'done', 'partial', 'failed'].includes(status)) return null;

  const inProgress = status === 'pending' || status === 'grading';
  const finalFailed = status === 'failed' || status === 'partial';
  const badgeText = graded
    ? '评分已完成'
    : inProgress
      ? 'AI 评分中'
      : status === 'done'
        ? '评分完成'
        : status === 'partial'
          ? '部分完成'
          : status === 'failed'
            ? '评分失败'
            : 'AI 评分记录';
  const badgeStyle = {
    ...tagBase,
    background: finalFailed ? '#fff7ed' : inProgress ? '#eef4ff' : graded ? '#ecfdf5' : '#eef4ff',
    color: finalFailed ? '#b45309' : inProgress ? '#1657d6' : graded ? '#0f766e' : '#1657d6'
  };

  /* AI 参考总分仅在服务端标记“AI 已评完、成绩生成中”的短暂状态显示，客户端不自行求和 */
  const aiReference = attempt.report && attempt.report.aiReference ? attempt.report.aiReference : null;
  const showPreviewTotal = !graded && !!aiReference;

  let statusBlock: any = null;
  if (inProgress) {
    statusBlock = (
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, background: '#eef4ff', color: '#1657d6', borderRadius: 9, padding: '8px 10px', fontSize: 12.5, lineHeight: 1.6, marginBottom: 6 }}>
        <LoadingOutlined />
        <span>
          AI 正在批改主观题
          {Number(g.totalCount) > 0 ? `（已完成 ${Number(g.doneCount) || 0}/${Number(g.totalCount)} 题）` : ''}，完成后本页会自动刷新。
        </span>
      </div>
    );
  } else if (finalFailed) {
    statusBlock = (
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, background: '#fff7ed', color: '#9a3412', borderRadius: 9, padding: '8px 10px', fontSize: 12.5, lineHeight: 1.65, marginBottom: 6 }}>
        <ExclamationCircleFilled style={{ marginTop: 3 }} />
        <span>{g.failureMessage || 'AI 评分暂不可用，已转教师人工评分。'}</span>
      </div>
    );
  } else if (graded) {
    statusBlock = hasAnyAi ? (
      <div style={{ fontSize: 12, color: '#0f766e', marginBottom: 4 }}>
        AI 评分已完成并自动生成最终成绩，以下为评分与反馈记录。
      </div>
    ) : null;
  }

  const body = (
    <>
      {statusBlock}
      {showPreviewTotal && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            background: '#f0f9ff',
            color: '#075985',
            borderRadius: 9,
            padding: '8px 10px',
            fontSize: 12.5,
            lineHeight: 1.6,
            marginBottom: 4
          }}
        >
          <span>AI 评分参考总分</span>
          <b>
            {formatScore(aiReference.totalScore)} / {formatScore(aiReference.fullScore)}
          </b>
          <span style={{ color: '#64748b' }}>（正在生成最终成绩）</span>
        </div>
      )}
      {essays.map((e, idx) => (
        <EssayFeedback key={e.qid || idx} detail={e} index={idx} graded={graded} status={status} mobile={mobile} />
      ))}
      {!graded && (
        <div style={{ marginTop: 8, fontSize: 11.5, color: '#94a3b8', lineHeight: 1.6 }}>
          主观题由 AI 自动评分，评分完成后自动生成最终成绩。
        </div>
      )}
    </>
  );

  if (mobile) {
    return (
      <div className="m-card">
        <div className="m-card-title" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span>
            <RobotOutlined style={{ marginRight: 4 }} />
            主观题 AI 评分
          </span>
          <span style={badgeStyle}>{badgeText}</span>
        </div>
        {body}
      </div>
    );
  }

  return (
    <Section title="主观题 AI 评分" extra={<span style={badgeStyle}>{badgeText}</span>}>
      {body}
    </Section>
  );
}
