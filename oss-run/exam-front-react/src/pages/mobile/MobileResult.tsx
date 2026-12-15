/**
 * 移动端成绩单
 *
 * 信息顺序与 PC 一致：先结论（总分环 + 判定 + 两个达标徽章），再证据（知识点组、逐题回顾）。
 * 移动端把「逐题回顾」做成折叠项，默认只展开错题，避免一屏刷不完。
 */
import { useEffect, useMemo, useState } from 'react';
import { Button, Tag } from 'antd';
import { CheckCircleFilled, CloseCircleFilled, DownOutlined, LeftOutlined, UpOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSession } from '../../contexts/session';
import { formatAnswer, formatDateTime, formatPercent, formatScore } from '../../utils/format';
import { dict } from '../../constants/dictionary';
import PageLoading from '../../components/PageLoading';

export default function MobileResult() {
  const { user } = useSession();
  const isTeacher = (user?.roles || []).includes('teacher');
  const { attemptId } = useParams();
  const [d, setD] = useState<any>(null);
  const [onlyWrong, setOnlyWrong] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const nav = useNavigate();

  useEffect(() => {
    if (!attemptId) return;
    const load = async () => {
      try {
        const r = await endpoints.v2StudentReportDetail(attemptId);
        setD(r);
        return;
      } catch {
        /* 非 V2 历史记录回退到主库答卷接口 */
      }
      endpoints.attemptResult(attemptId).then(setD).catch(() => {});
    };
    load();
  }, [attemptId]);

  const fullScore = useMemo(
    () => (d?.details || []).reduce((s: number, x: any) => s + Number(x.score || 0), 0) || 100,
    [d]
  );

  if (!d) return <PageLoading tip="正在加载成绩单…" minHeight={280} />;

  const graded = d.status === 'graded';
  const pass = graded && d.dualPass;
  const groups: any[] = d.groups || [];
  const notPassed = groups.filter((g) => !g.passed).length;
  const wrongCount = (d.details || []).filter((x: any) => Number(x.awarded) < Number(x.score)).length;
  const pct = Math.min(100, Math.round(((d.totalScore || 0) / fullScore) * 100));
  const ringColor = pass ? '#0F9D76' : graded ? '#C2761B' : '#C7D2E2';
  const details = (d.details || []).filter((x: any) => (onlyWrong ? Number(x.awarded) < Number(x.score) : true));

  const verdict = !graded ? '待教师确认' : pass ? '双达标通过' : '未达到双达标';
  const verdictTip = !graded
    ? '简答题已完成 AI 初评，教师确认后成绩生效，页面会自动刷新。'
    : pass
      ? '总分与知识点组均达标，双达标通过。'
      : notPassed > 0
        ? `还有 ${notPassed} 个知识点组未达标，可再次作答。`
        : d.failReason || '总分未达及格线，可再次作答。';

  const toggle = (qid: string) => {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(qid)) next.delete(qid);
      else next.add(qid);
      return next;
    });
  };

  return (
    <>
      {!graded && (
        <div className="m-card" style={{ borderColor: '#f5e0bb', background: '#fdf6ec' }}>
          <p style={{ margin: 0, fontSize: 12.5, lineHeight: 1.8, color: '#a25c0d' }}>
            简答题已完成 AI 初评，待教师确认后成绩生效，页面将自动刷新。
          </p>
        </div>
      )}

      <div className="m-card">
        <div className="m-score">
          <div className="m-score-ring" style={{ ['--m-p' as any]: pct, ['--m-ring' as any]: graded ? ringColor : '#C7D2E2' }}>
            <b style={{ color: graded ? ringColor : '#A3B0C2' }}>{graded ? formatScore(d.totalScore) : '—'}</b>
            <i>总分 {formatScore(fullScore)}</i>
          </div>
          <div className="m-verdict">
            <h2 style={{ color: !graded ? '#A3B0C2' : pass ? '#0F9D76' : '#C2761B' }}>
              {graded ? pass ? <CheckCircleFilled /> : <CloseCircleFilled /> : null} {verdict}
            </h2>
            <p>{verdictTip}</p>
            <div className="m-badges">
              <span className={`m-badge ${graded && d.totalPassed ? 'ok' : graded ? 'bad' : ''}`}>
                总分 {formatScore(d.totalScore)}/{formatScore(d.passLine)}
              </span>
              <span className={`m-badge ${!graded ? '' : notPassed === 0 ? 'ok' : 'bad'}`}>
                知识点组 {groups.filter((g) => g.passed).length}/{groups.length}
              </span>
              {d.level === 'excellent' && <span className="m-badge gold">优秀</span>}
            </div>
          </div>
        </div>
        <p className="m-hint" style={{ margin: '10px 0 0' }}>
          {d.examTitle}
          {graded && d.submittedAt ? ` · 提交于 ${formatDateTime(d.submittedAt)}` : ''}
        </p>

        {d.rank != null && (
          <div
            style={{
              marginTop: 12,
              padding: '10px 12px',
              borderRadius: 12,
              background: '#f5f8ff',
              border: '1px solid #e1ecff',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap'
            }}
          >
            <div>
              <div style={{ fontSize: 11.5, color: '#64748b' }}>我的排名</div>
              <div style={{ fontSize: 16, fontWeight: 800, color: '#1677ff', marginTop: 2 }}>
                第 {d.rank} 名 · {formatScore(d.totalScore)} 分
              </div>
            </div>
            <div style={{ fontSize: 12, color: '#475569', textAlign: 'right' }}>
              {d.durationSec ? `用时 ${Math.floor(d.durationSec / 60)}分${d.durationSec % 60}秒` : ''}
              {d.durationSec && d.beatPercent != null ? ' · ' : ''}
              {d.beatPercent != null ? `超过全班 ${d.beatPercent}% 同学` : ''}
            </div>
          </div>
        )}
      </div>

      {groups.length > 0 && (
        <div className="m-card">
          <div className="m-card-title">
            知识点组达标
            <span className="m-sub">{notPassed === 0 ? '全部达标' : `未达标 ${notPassed} 组`}</span>
          </div>
          {groups.map((g) => {
            const rate = Math.round(Number(g.rate) * 100);
            const th = Math.round(Number(g.threshold) * 100);
            return (
              <div className="m-kp-row" key={g.id}>
                <div className="m-kp-head">
                  {g.passed ? <CheckCircleFilled style={{ color: '#0F9D76' }} /> : <CloseCircleFilled style={{ color: '#D4380D' }} />}
                  <b>{g.name}</b>
                  <span className="m-badge" style={{ background: 'transparent', padding: 0, color: g.passed ? '#0F9D76' : '#C2761B' }}>
                    {rate}% / ≥{th}%
                  </span>
                </div>
                <div className="m-bar" style={{ ['--m-bar-c' as any]: g.passed ? '#0F9D76' : '#C2761B' }}>
                  <i style={{ width: `${Math.min(100, rate)}%` }} />
                </div>
                <div className="m-hint" style={{ marginTop: 4 }}>
                  达标线在 {th}% 处（{formatPercent(g.threshold)}）
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="m-card">
        <div className="m-card-title">
          逐题回顾
          <span className="m-sub">{details.length} 题</span>
        </div>
        <div className="m-chips" style={{ margin: '2px 0 6px' }}>
          <button type="button" className={`m-chip${!onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(false)}>
            全部
          </button>
          <button type="button" className={`m-chip${onlyWrong ? ' on' : ''}`} onClick={() => setOnlyWrong(true)}>
            只看错题 {wrongCount}
          </button>
        </div>

        {d.answersLocked ? (
          <p className="m-hint" style={{ margin: 0 }}>
            本卷设置为成绩生效后可见解析，请稍后回来查看。
          </p>
        ) : details.length === 0 ? (
          <p className="m-hint" style={{ margin: 0 }}>
            本次没有错题，全部答对。
          </p>
        ) : (
          details.map((x: any, i: number) => {
            const full = Number(x.awarded) >= Number(x.score);
            const expanded = open.has(x.qid);
            return (
              <div className="m-q-item" key={x.qid}>
                <div
                  className="m-q-top"
                  role="button"
                  tabIndex={0}
                  onClick={() => toggle(x.qid)}
                  onKeyDown={(e) => e.key === 'Enter' && toggle(x.qid)}
                  style={{ cursor: 'pointer' }}
                >
                  <span className="idx">{String(i + 1).padStart(2, '0')}</span>
                  <div className="m-q-stem">
                    {x.stem}
                    <div style={{ marginTop: 5, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                        {dict('questionType', x.type).label}
                      </Tag>
                      {x.groupName && <span className="m-badge gold">{x.groupName}</span>}
                      <span className={`m-badge ${full ? 'ok' : Number(x.awarded) <= 0 ? 'bad' : 'warn'}`}>
                        得分 {formatScore(x.awarded)} / {formatScore(x.score)}
                      </span>
                    </div>
                    <div className="m-q-ans">
                      <span className={full ? 'ok' : 'bad'}>
                        我的答案 <b>{formatAnswer(x.myAnswer, x.type) || '未作答'}</b>
                      </span>
                      <span>
                        正确答案 <b>{formatAnswer(x.answer, x.type)}</b>
                      </span>
                    </div>
                  </div>
                  <span style={{ color: '#c3cede', fontSize: 12, paddingTop: 2 }}>{expanded ? <UpOutlined /> : <DownOutlined />}</span>
                </div>

                {expanded && (
                  <>
                    {(x.options || []).length > 0 && (
                      <div className="m-options">
                        {(x.options || []).map((o: any) => {
                          const isRight = String(x.answer || '').includes(o.id);
                          const isMine = String(x.myAnswer || '').includes(o.id);
                          return (
                            <div key={o.id} className={`opt${isRight ? ' hit' : isMine ? ' miss' : ''}`}>
                              <b>{o.id}.</b>
                              <span>{o.content}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                    <div className="m-analysis">
                      <b style={{ color: '#415066' }}>解析：</b>
                      {x.analysis || '该题暂未录入解析，可联系任课教师补充。'}
                    </div>
                    {x.ai && (
                      <p className="m-hint" style={{ margin: '6px 0 0' }}>
                        AI 初评 {formatScore(x.ai.score ?? x.awarded)} 分 · 置信度 {formatPercent(x.ai.confidence)}
                      </p>
                    )}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      <div style={{ height: 8 }} />

      <Button block size="large" icon={<LeftOutlined />} onClick={() => nav(isTeacher ? '/manage' : '/reports')}>
        {isTeacher ? '返回考试管理' : '返回历史解析报告'}
      </Button>
    </>
  );
}
