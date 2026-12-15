/**
 * 学员端：历史解析报告列表（从排行榜移入「我的」入口；展示个人排名、分数、用时与超越比例）
 */
import { useEffect, useState } from 'react';
import { FileTextOutlined, LockOutlined, RightOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { formatDateTime, formatScore } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

function fmtSec(sec?: number) {
  if (!sec) return '—';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}分${s}秒`;
}

export default function MobileReports() {
  const nav = useNavigate();
  const [reports, setReports] = useState<any[] | null>(null);

  useEffect(() => {
    endpoints
      .v2StudentReports()
      .then((r: any) => setReports(r?.items || []))
      .catch(() => setReports([]));
  }, []);

  if (!reports) return <PageLoading tip="正在加载历史解析报告…" minHeight={280} />;

  return (
    <>
      {reports.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty description="暂无历史考试解析报告" />
        </div>
      ) : (
        reports.map((r) => (
          <article
            key={r.attemptId}
            className="kb-exam-item"
            style={{ cursor: r.answerReleased ? 'pointer' : 'default' }}
            onClick={() => r.answerReleased && nav(`/result/${r.attemptId}`)}
          >
            <div className="kb-exam-top">
              <h4 className="kb-exam-title">{r.examTitle}</h4>
              <b style={{ fontSize: 19, fontVariantNumeric: 'tabular-nums', color: r.passed ? '#059669' : '#dc2626' }}>
                {formatScore(r.score)}分
              </b>
            </div>

            {/* 原排行榜里的个人成绩与超越比例，移至解析报告卡片突出展示 */}
            <div
              style={{
                marginTop: 8,
                padding: '8px 10px',
                borderRadius: 10,
                background: '#f5f8ff',
                fontSize: 12.5,
                color: '#1e3a8a',
                fontWeight: 600
              }}
            >
              我的排名：第 {r.rank || '-'} 名 · {formatScore(r.score)} 分 · 用时 {fmtSec(r.durationSec)} · 超过全班 {r.beatPercent ?? 0}% 同学
            </div>

            <div className="kb-exam-meta">
              <span>{r.courseName}</span>
              {r.chapterName && <span>{r.chapterName}</span>}
              <span>错题 {r.wrongCount || 0} 道</span>
            </div>

            <div className="kb-exam-foot">
              <span className="kb-exam-time">提交于 {formatDateTime(r.submittedAt)}</span>
              {r.answerReleased ? (
                <button
                  type="button"
                  className="kb-pill-btn pri"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    nav(`/result/${r.attemptId}`);
                  }}
                >
                  <FileTextOutlined />
                  <span>查看解析报告</span>
                  <RightOutlined style={{ fontSize: 10 }} />
                </button>
              ) : (
                <span className="kb-tag gray">
                  <LockOutlined style={{ marginRight: 4 }} />
                  待开放
                </span>
              )}
            </div>
          </article>
        ))
      )}
    </>
  );
}
