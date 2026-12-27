/**
 * 移动端考试详情
 *
 * PC 版是「左内容 + 右 340px 操作栏」的双栏，窄屏下右栏会被挤出视口（实测错位）。
 * 移动端改为单列 + 吸底操作栏，信息顺序与 PC 一致：说明 → 学习进度 → 判定规则 → 作答记录。
 * 判定口径不做任何本地重算，全部使用服务端下发的 unlocked / lockReason / eligibility。
 */
import { useEffect, useState } from 'react';
import { Button, Tag } from 'antd';
import { LockOutlined, RightOutlined } from '@ant-design/icons';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../../api';
import { useSyncRefresh } from '../../contexts/sync';
import { formatDateTime, formatPercent, formatScore } from '../../utils/format';
import { dict } from '../../constants/dictionary';
import { useSession } from '../../contexts/session';
import { StatusTag } from '../../components';
import PageLoading from '../../components/PageLoading';
import PageError from '../../components/PageError';

export default function MobileExamDetail() {
  const { examId } = useParams();
  const { user } = useSession();
  const [d, setD] = useState<any>(null);
  const [adm, setAdm] = useState<any>(null);
  const [starting, setStarting] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [admError, setAdmError] = useState(false);
  const [admReload, setAdmReload] = useState(0);
  const nav = useNavigate();

  const canSeeAdmission = !!(user && (user.permissions || []).includes('stats:read'));
  const isStudent = !canSeeAdmission;
  const isAdminTester = !isStudent && (user?.roles || []).includes('admin');
  const canTakeExam = isStudent || isAdminTester;

  /* 管理员发布新考试 / 调整考试时间后，详情页自动重新拉取（开始 / 截止时间与可考状态保持同步） */
  useSyncRefresh(['exam.published', 'exam.status'], () => setReloadKey((k) => k + 1));

  /* 到达开始时间或截止时间边界时自动刷新一次，按钮与状态无需手动刷新即可切换 */
  useEffect(() => {
    if (!d) return;
    const nowMs = Date.now();
    const marks = [d.startAt, d.endAt]
      .map((v) => (v ? new Date(v).getTime() : NaN))
      .filter((n) => Number.isFinite(n) && n > nowMs)
      .sort((a, b) => a - b);
    if (!marks.length) return;
    const delay = Math.min(Math.max(marks[0] - nowMs + 300, 200), 2147483000);
    const timer = window.setTimeout(() => setReloadKey((k) => k + 1), delay);
    return () => window.clearTimeout(timer);
  }, [d, reloadKey]);

  useEffect(() => {
    if (!examId) return;
    let alive = true;
    setLoadError(false);
    endpoints
      .exam(examId)
      .then((r) => {
        if (alive) setD(r);
      })
      .catch(() => {
        if (alive) setLoadError(true);
      });
    return () => {
      alive = false;
    };
  }, [examId, reloadKey]);

  /* 教师/管理员才拉名单：移动端只展示分组计数，完整名单引导到电脑端 */
  useEffect(() => {
    if (!examId || !canSeeAdmission) return;
    let alive = true;
    setAdmError(false);
    endpoints
      .examAdmission(examId)
      .then((r) => {
        if (alive) setAdm(r);
      })
      .catch(() => {
        if (alive) setAdmError(true);
      });
    return () => {
      alive = false;
    };
  }, [examId, canSeeAdmission, admReload]);

  if (!d) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="考试详情加载失败"
            description="考试可能已下架或网络不稳定，请重试"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载考试详情…" minHeight={280} />;
  }

  /* 有进行中的答卷时直接进入，不再重复开考：服务端已保留快照、答案与剩余时间，
     与大厅「继续答题」走同一条链路（PC 端大厅也是直达答题页）。 */
  const start = async () => {
    if (d?.ongoingAttemptId) {
      nav(`/answer/${d.ongoingAttemptId}`);
      return;
    }
    /* 已交卷的非管理员学员：每人限作答一次（交卷后仅见分数，答案考试结束后开放），直接进入成绩页 */
    if (!isAdminTester && d?.bestAttemptId) {
      nav(`/result/${d.bestAttemptId}`);
      return;
    }
    setStarting(true);
    try {
      const r = await endpoints.startAttempt(examId!);
      nav(`/answer/${r.attemptId}`);
    } finally {
      setStarting(false);
    }
  };

  const elig = d.eligibility || {};
  const gated = elig.source === 'learning' || elig.source === 'local';
  const admSummary = adm?.summary;
  const threshold = Number(isStudent ? elig.unlockThreshold ?? 0 : adm?.threshold ?? elig.unlockThreshold ?? 0) || 0;
  const progress = Number(isStudent ? elig.progress ?? 0 : adm?.total ? Math.round((((admSummary?.completed ?? 0) + (admSummary?.atThreshold ?? 0)) / adm.total) * 100) : 0) || 0;
  const showProgress = isStudent ? gated : !!admSummary;
  const denied = isStudent && elig.decision === 'deny';

  const verdictTag = !showProgress
    ? { color: 'default', text: '未接入' }
    : !isStudent
      ? { color: 'blue', text: isAdminTester ? '管理员视图' : '教师视图' }
      : elig.decision === 'allow'
        ? { color: 'green', text: '已达标' }
        : elig.decision === 'deny'
          ? { color: 'orange', text: '未达标' }
          : { color: 'blue', text: '校验中' };

  const barColor = denied ? '#C2761B' : '#1657D6';
  const history: any[] = d.history || [];
  const dist = Object.entries(d.typeDist || {});

  /* 学员在手机端可正式作答；开考判定完全用服务端下发的 unlocked / lockReason，
     前端不做任何本地重算，闸门与开放时间窗仍由开考接口兜底校验。 */
  const ongoingId: string | undefined = d.ongoingAttemptId;
  const actionLabel = !d.unlocked
    ? d.lockType === 'learning_progress'
      ? '学习进度未达标，暂不可开考'
      : d.lockReason || '暂不可开考'
    : ongoingId
      ? '继续答题'
      : isAdminTester
        ? d.bestAttemptId
          ? '重新开始（管理员测试）'
          : '开始考试（管理员测试）'
        : d.bestAttemptId
          ? '已交卷 · 查看成绩'
          : '开始考试';

  return (
    <>
      {admError && canSeeAdmission && (
        <PageError
          compact
          title="开考进度名单加载失败"
          description="分组完成计数暂不可用，重试可恢复"
          onRetry={() => setAdmReload((k) => k + 1)}
          style={{ marginBottom: 12 }}
        />
      )}
      <div className="m-card">
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <h1 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 16.5, lineHeight: 1.45, fontWeight: 700, color: 'var(--yj-text)' }}>
            {d.title}
          </h1>
          <StatusTag kind="examType" value={d.type} />
        </div>
        {d.paperDesc || d.remark ? <p className="m-hint" style={{ margin: '7px 0 0' }}>{d.paperDesc || d.remark}</p> : null}

        <div className="m-divider" />

        <div className="m-field-grid">
          <div className="m-field">
            <span>题量 / 总分</span>
            <b>
              {d.questionCount} 题 / {formatScore(d.totalScore)}
            </b>
          </div>
          <div className="m-field">
            <span>及格线</span>
            <b>{formatScore(d.passLine)} 分</b>
          </div>
          {/* 课名通常与标题重复且较长，占满整行，避免在半栏里被折成「…到交 / 互」 */}
          <div className="m-field" style={{ gridColumn: '1 / -1' }}>
            <span>课程</span>
            <b>{d.courseName || '—'}</b>
          </div>
          <div className="m-field" style={{ gridColumn: '1 / -1' }}>
            <span>防作弊等级</span>
            <b>{dict('cheatLevel', d.rules?.cheatLevel).label}</b>
          </div>
          <div className="m-field">
            <span>开始时间</span>
            <b style={{ fontSize: 12.5 }}>{formatDateTime(d.startAt)}</b>
          </div>
          <div className="m-field">
            <span>截止时间</span>
            <b style={{ fontSize: 12.5 }}>{formatDateTime(d.endAt)}</b>
          </div>
        </div>
      </div>

      {/* 学习进度：学员端已取消考试准入（学习进度/前置章节不再拦人），此卡对学员不再渲染；
          教师与管理员仍看得到本场学员进度与达标名单，口径与 PC 一致。 */}
      {(!isStudent || showProgress) && (
      <div className="m-card">
        <div className="m-card-title">
          学习进度
          <span className="m-sub">自学平台</span>
          <Tag color={verdictTag.color} style={{ marginLeft: 'auto' }}>
            {verdictTag.text}
          </Tag>
        </div>
        {showProgress ? (
          <>
            <div className="m-bar" style={{ ['--m-bar-c' as any]: barColor }}>
              <i style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
            </div>
            <div className="m-field-grid" style={{ marginTop: 10 }}>
              <div className="m-field">
                <span>当前进度</span>
                <b>{Math.round(progress)}%</b>
              </div>
              <div className="m-field">
                <span>解锁阈值</span>
                <b>{threshold}%</b>
              </div>
              <div className="m-field">
                <span>{isStudent ? '完成情况' : '本场学员'}</span>
                <b style={{ fontSize: 12.5 }}>
                  {isStudent
                    ? elig.totalChapters
                      ? `${elig.completedChapters ?? 0} / ${elig.totalChapters} 章`
                      : '—'
                    : admSummary
                      ? `${(admSummary.completed ?? 0) + (admSummary.atThreshold ?? 0)} / ${admSummary.total ?? 0} 人已达标`
                      : '—'}
                </b>
              </div>
              <div className="m-field">
                <span>校验时间</span>
                <b style={{ fontSize: 12.5 }}>
                  {isStudent ? (elig.checkedAt ? formatDateTime(elig.checkedAt) : '—') : adm?.generatedAt ? formatDateTime(adm.generatedAt) : '—'}
                </b>
              </div>
            </div>
            {elig.learningUrl ? (
              <a href={elig.learningUrl} target="_blank" rel="noreferrer" style={{ display: 'inline-block', marginTop: 9, fontSize: 12.5 }}>
                前往自学平台查看学习进度 →
              </a>
            ) : null}
            {!isStudent && admSummary && (
              <div className="m-hint" style={{ marginTop: 9 }}>
                完整学员名单（含每名学员进度与分组）请在电脑端查看。
              </div>
            )}
          </>
        ) : (
          <p className="m-hint" style={{ margin: 0 }}>
            {elig.skipped === 'no_course_bound' ? '本场考试未绑定课程，按自有规则独立判定。' : '本场考试不参与学习进度解锁。'}
          </p>
        )}
      </div>
      )}

      <div className="m-card">
        <div className="m-card-title">判定规则（双达标）</div>
        <ul className="m-rule-list">
          {gated && threshold > 0 && (
            <li>
              前置闸门：本课程学习进度 ≥ <b>{threshold}%</b>
            </li>
          )}
          <li>
            总分达到及格线 <b>{formatScore(d.passLine)} 分</b>
          </li>
          {(d.groups || []).map((g: any) => (
            <li key={g.id}>
              「{g.name}」得分率 ≥ {formatPercent(g.threshold)}（权重 {g.weight}%）
            </li>
          ))}
          <li>两项同时满足才算通过</li>
          <li>
            题序{d.rules?.shuffleQuestion ? '随机' : '固定'} · {d.rules?.allowBacktrack ? '可回查修改' : '禁止回查'} ·{' '}
            交卷后仅见分数，考试结束后开放答案与解析
            {d.endAt ? `（${formatDateTime(d.endAt)}）` : ''}
          </li>
        </ul>
      </div>

      {dist.length > 0 && (
        <div className="m-card">
          <div className="m-card-title">本场构成</div>
          {dist.map(([t, n]) => (
            <div key={t} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, padding: '5px 0', color: 'var(--yj-text-2)' }}>
              <span>{dict('questionType', t).label}</span>
              <b>{n as number} 题</b>
            </div>
          ))}
        </div>
      )}

      <div className="m-card">
        <div className="m-card-title">
          我的作答记录
          <span className="m-sub">共 {history.length} 次</span>
        </div>
        {history.length === 0 ? (
          <p className="m-hint" style={{ margin: 0 }}>
            还没有作答记录
          </p>
        ) : (
          history.slice(0, 5).map((h) => (
            <div
              key={h.id}
              className="m-hist"
              role="button"
              tabIndex={0}
              onClick={() => nav(`/result/${h.id}`)}
              onKeyDown={(e) => e.key === 'Enter' && nav(`/result/${h.id}`)}
              style={{ cursor: 'pointer' }}
            >
              <StatusTag kind="recordStatus" value={h.status} />
              <span className="no">{h.id}</span>
              <b style={{ fontVariantNumeric: 'tabular-nums' }}>{formatScore(h.totalScore)}</b>
              <span className="tm">{h.submittedAt ? formatDateTime(h.submittedAt) : '—'}</span>
              <RightOutlined style={{ color: '#c3cede', fontSize: 12 }} />
            </div>
          ))
        )}
      </div>

      {/* 吸底操作栏占位：避免最后一张卡片被固定栏盖住（含 Tab 高度） */}
      <div style={{ height: 'calc(112px + env(safe-area-inset-bottom))' }} aria-hidden />

      <div className="m-actionbar">
        {canTakeExam ? (
          <>
            <p className="m-tip">
              {!d.unlocked && denied
                ? `当前进度 ${Math.round(progress)}%，需达 ${threshold}% 后自动解锁。`
                : isAdminTester
                  ? '管理员测试开考：不校验学习进度，用于验证作答、交卷与判分链路；答卷按普通成绩记录并全程留痕。'
                  : ongoingId
                    ? '已为你保留进行中的答卷，进入后按剩余时间继续计时。'
                    : d.bestAttemptId
                      ? '本场考试已交卷，每人限作答一次；点击可查看成绩，标准答案与解析将在考试结束后开放。'
                      : '开考后计时立即开始，答案每 20 秒自动保存；切屏与复制粘贴会被记录（仅留痕，不阻断作答）。'}
            </p>
            <Button type="primary" size="large" block loading={starting} disabled={!d.unlocked} onClick={start}>
              {actionLabel}
            </Button>
          </>
        ) : (
          <>
            <p className="m-tip">教师账号不参与本场考试；能否开考以开考瞬间实时回源自学平台的结果为准。</p>
            <Button type="primary" size="large" block disabled icon={<LockOutlined />}>
              教师账号不参与本场考试
            </Button>
          </>
        )}
      </div>

    </>
  );
}
