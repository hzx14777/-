/**
 * 考试详情：说明、题型分布、判定规则、历史记录
 * 时间、分数、状态统一走 utils/format 与 StatusTag（§5.1 统一展示规则）
 */
import { useEffect, useState } from 'react';
import { Alert, Button, Card, Descriptions, Progress, Tag, Typography } from 'antd';
import { useNavigate, useParams } from 'react-router-dom';
import { endpoints } from '../api';
import { formatDateTime, formatPercent, formatScore } from '../utils/format';
import { dict } from '../constants/dictionary';
import { useSession } from '../contexts/session';
import { PageContainer, PageLoading, Section, DataTable, StatusTag } from '../components';

/** 学员开考进度分组：沿用后端 examAdmission 的口径，前端只做展示映射，不在本地重算阈值 */
const ADM_GROUPS: Record<string, { label: string; color: string }> = {
  completed: { label: '已完成', color: 'green' },
  atThreshold: { label: '已达阈值待完成', color: 'blue' },
  below: { label: '未达阈值', color: 'orange' },
  noRecord: { label: '无进度数据', color: 'default' }
};

export default function ExamDetail() {
  const { examId } = useParams();
  const { user } = useSession();
  const [d, setD] = useState<any>(null);
  const [starting, setStarting] = useState(false);
  const [adm, setAdm] = useState<any>(null);
  const nav = useNavigate();

  /* 教师/管理员才拉名单：权限点来自 /me，前端控制仅影响体验，服务端另有 stats:read 校验 */
  const canSeeAdmission = !!(user && (user.permissions || []).includes('stats:read'));
  /* 教师/管理员看到的是「学员闸门结果」，不是自己的开考判定；管理员另开测试作答入口，教师不参与本场考试 */
  const isStudent = !canSeeAdmission;
  /* 管理员测试开考（2026-12-12）：管理员账号要验证完整链路，故与服务端 isAdminTester 同口径放开作答入口；
     教师不在放开范围内，仍只看到「教师账号不参与本场考试」的说明。 */
  const isAdminTester = !isStudent && (user?.roles || []).includes('admin');
  const canTakeExam = isStudent || isAdminTester;

  useEffect(() => {
    if (examId) endpoints.exam(examId).then(setD).catch(() => {});
  }, [examId]);

  useEffect(() => {
    if (examId && canSeeAdmission) endpoints.examAdmission(examId).then(setAdm).catch(() => {});
  }, [examId, canSeeAdmission]);

  if (!d) return <PageLoading tip="正在加载考试详情…" minHeight={320} />;

  const start = async () => {
    setStarting(true);
    try {
      const r = await endpoints.startAttempt(examId!);
      nav(`/answer/${r.attemptId}`);
    } finally {
      setStarting(false);
    }
  };

  const dist = Object.entries(d.typeDist || {});
  /* 三平台闸门的实时判定结果（three-platform/1.0）：deny 置灰、pending 提示重试。
   * 断点 2 修复后，后端对 allow/deny/pending/skip 都下发同一套字段，
   * 页面据此常驻展示「学习进度」，「已达标」与「未接入」不再都渲染成空白。 */
  const elig = d.eligibility as
    | {
        decision?: string;
        skipped?: string;
        source?: string;
        progress?: number | null;
        unlockThreshold?: number | null;
        completed?: boolean;
        completedChapters?: number | null;
        totalChapters?: number | null;
        elapsedMs?: number | null;
        requestId?: string;
        courseName?: string;
        learningUrl?: string;
        message?: string;
        checkedAt?: string;
      }
    | undefined;
  /* source 两种口径：
   *   learning —— 开考闸门实时回源自学平台（三平台通道启用时）
   *   local    —— 回源通道未启用，按考试声明的 unlockPolicy 用本地同步进度判定（与开考端点同一函数） */
  const gated = !!elig && (elig.source === 'learning' || elig.source === 'local');

  /* ---- 学习进度：一套骨架、三种账号（学员 / 教师 / 管理员）共用 ----
   * 学员看的是「自己的闸门结果」，教师与管理员看的是「本场学员的达标统计」。
   * 2026-11-07 版式对齐：此前教师/管理员视图退化成一行说明文字，
   * 与学员页的「标签 + 进度条 + 字段网格 + 回平台链接」结构不一致，
   * 现统一为同一套组件与间距，只有数据来源不同。 */
  const admSummary = adm?.summary || null;
  const staffOk = (admSummary?.completed ?? 0) + (admSummary?.atThreshold ?? 0);
  const staffTotal = admSummary?.total ?? 0;
  const staffPct = staffTotal ? Math.round((staffOk / staffTotal) * 100) : 0;

  /* 是否具备可视化数据：学员看闸门是否接入，教师看名单是否已加载 */
  const showProgress = isStudent ? gated : !!admSummary;

  const thresholdPct = Math.max(
    0,
    Math.min(100, Number(isStudent ? (elig?.unlockThreshold ?? 0) : (adm?.threshold ?? elig?.unlockThreshold ?? 0)))
  );
  const progressPct = Math.max(0, Math.min(100, Number(isStudent ? (elig?.progress ?? 0) : staffPct)));

  const progressTag = !showProgress
    ? { color: 'default', text: '未接入' }
    : !isStudent
      ? { color: 'blue', text: isAdminTester ? '管理员视图' : '教师视图' }
      : elig?.decision === 'allow'
        ? { color: 'green', text: '已达标' }
        : elig?.decision === 'deny'
          ? { color: 'orange', text: '未达标' }
          : { color: 'blue', text: '校验中' };

  const progressHint = !showProgress
    ? '本平台未接入，或本场不参与学习进度解锁'
    : isStudent
      ? elig?.source === 'local'
        ? '判定口径：按自学平台同步到本平台的学习进度判定，达到阈值即解锁（大厅、详情与开考同一口径）'
        : '判定口径：打开/开考瞬间实时回源自学平台，只认响应里的 unlocked=true，不用本地缓存'
      : '判定口径：与开考判定同一口径统计；此处名单用于排布与提醒';

  /* 字段网格逐项对齐：标签与顺序三种账号完全一致，只有取值不同 */
  const courseText = (isStudent ? elig?.courseName : adm?.courseName || elig?.courseName) || d.courseName || '—';
  const chapterText = isStudent
    ? elig?.totalChapters
      ? `${elig.completedChapters ?? 0} / ${elig.totalChapters} 章`
      : '—'
    : staffTotal
      ? `${staffOk} / ${staffTotal} 人已达标`
      : '—';
  const checkedText = isStudent
    ? elig?.checkedAt
      ? formatDateTime(elig.checkedAt)
      : '—'
    : adm?.generatedAt
      ? formatDateTime(adm.generatedAt)
      : '—';
  const elapsedText = isStudent
    ? elig?.elapsedMs != null
      ? `${elig.elapsedMs} ms`
      : '—'
    : isAdminTester
      ? '—（管理员视图不回源）'
      : '—（教师账号不参与回源）';
  const requestHint = isStudent ? elig?.requestId : undefined;
  const learningUrl = elig?.learningUrl;
  const barColor = isStudent && elig?.decision === 'deny' ? '#C2761B' : '#1657D6';

  const skipText =
    elig?.skipped === 'disabled'
      ? '本平台尚未开启学习进度闸门（YJ_THREE_ENABLED≠1），开考不校验自学平台进度。'
      : elig?.skipped === 'no_course_bound'
        ? '本场考试未绑定课程，按自有规则独立判定，不参与学习进度解锁。'
        : '本场考试不参与学习进度解锁。';
  const emptyProgressText = !isStudent && !adm ? '正在加载本场学员进度…' : skipText;

  return (
    <PageContainer title={d.title} description={d.paperDesc || d.remark}>
      {/* 双栏（正文 + 340 侧栏）；窄屏（手机切到电脑版）由 .yj-exam-detail 的媒体查询收成单栏，
          避免固定 340px 侧栏把整页撑出横向滚动 */}
      <div className="yj-exam-detail">
        <div>
          <Section title="考试说明">
            <Descriptions column={2} size="small">
              <Descriptions.Item label="题型">{dict('examType', d.type).label}</Descriptions.Item>
              <Descriptions.Item label="课程">{d.courseName}</Descriptions.Item>
              <Descriptions.Item label="题量 / 总分">
                {d.questionCount} 题 / {formatScore(d.totalScore)} 分
              </Descriptions.Item>
              <Descriptions.Item label="及格线">{formatScore(d.passLine)} 分</Descriptions.Item>
              <Descriptions.Item label="开始时间">{formatDateTime(d.startAt)}</Descriptions.Item>
              <Descriptions.Item label="截止时间">{formatDateTime(d.endAt)}</Descriptions.Item>
              <Descriptions.Item label="防作弊等级">{dict('cheatLevel', d.rules.cheatLevel).label}</Descriptions.Item>
            </Descriptions>
          </Section>

          {/* 学习进度（自学平台）：常驻展示位，三种账号共用同一骨架。
              改造前只有在被拦截时右侧才冒出一个进度条，allow 与 skip 在页面上都是空白；
              现在标签/进度条/字段/链接的位置与样式对学员、教师、管理员完全一致。 */}
          {/* 学员端已取消考试准入，这张卡对学员不再渲染；教师/管理员保留名单口径 */}
          {(!isStudent || showProgress) && (
          <Section title="学习进度（自学平台）">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
              <Tag color={progressTag.color}>{progressTag.text}</Tag>
              <span className="yj-hint">{progressHint}</span>
            </div>
            {showProgress ? (
              <>
                <Progress
                  percent={progressPct}
                  success={{ percent: thresholdPct }}
                  format={(p) => `${p}%`}
                  strokeColor={barColor}
                  style={{ maxWidth: 520 }}
                />
                <Descriptions column={2} size="small" style={{ marginTop: 6 }}>
                  <Descriptions.Item label="课程">{courseText}</Descriptions.Item>
                  <Descriptions.Item label="解锁阈值">{thresholdPct}%</Descriptions.Item>
                  <Descriptions.Item label="完成情况">{chapterText}</Descriptions.Item>
                  <Descriptions.Item label="校验时间">{checkedText}</Descriptions.Item>
                  <Descriptions.Item label="回源耗时" span={2}>
                    <span className="num">{elapsedText}</span>
                    {requestHint ? <span className="yj-hint" style={{ marginLeft: 8 }}>请求号 {requestHint}</span> : null}
                  </Descriptions.Item>
                </Descriptions>
                {learningUrl ? (
                  <div style={{ marginTop: 2 }}>
                    <a href={learningUrl} target="_blank" rel="noreferrer">
                      前往自学平台查看学习进度 →
                    </a>
                  </div>
                ) : null}
              </>
            ) : (
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: 0, lineHeight: 1.9 }}>
                {emptyProgressText}
              </Typography.Paragraph>
            )}
          </Section>
          )}

          <Section title="判定规则（双达标）">
            <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 2, color: '#44506a', fontSize: 13 }}>
              {/* 只在实际被闸门拦住时写「未达标不开考」：学员端准入已取消，
                  管理员/教师视图也不该再声称一道不存在的门（阈值见上方「解锁阈值」） */}
              {gated && thresholdPct > 0 && (
                <li>
                  前置闸门：本课程学习进度 ≥ <b>{thresholdPct}%</b>
                  {elig?.source === 'local' ? '（按自学平台同步进度判定，未达标不开考）' : '（自学平台实时回源，未达标不开考）'}
                </li>
              )}
              <li>总分达到及格线 <b>{formatScore(d.passLine)} 分</b></li>
              {(d.groups || []).map((g: any) => (
                <li key={g.id}>
                  知识点组「{g.name}」得分率 ≥ {formatPercent(g.threshold)}（权重 {g.weight}%）
                </li>
              ))}
              <li>两项同时满足才算通过；仅总分过线时，未达标知识点组会给出补强建议</li>
              <li>
                答卷规则：{d.rules.allowBacktrack ? '可回查修改' : '禁止回查'} · 题序{d.rules.shuffleQuestion ? '随机' : '固定'} ·{' '}
                交卷后仅见分数，考试结束后开放答案与解析{d.endAt ? `（${formatDateTime(d.endAt)}）` : ''}
              </li>
            </ul>
          </Section>

          <Section title="我的作答记录">
            <DataTable
              rowKey="id"
              pagination={false}
              emptyText="还没有作答记录"
              dataSource={d.history || []}
              columns={[
                { title: '答卷', dataIndex: 'id' },
                { title: '状态', dataIndex: 'status', width: 100, render: (s: string) => <StatusTag kind="recordStatus" value={s} /> },
                { title: '总分', dataIndex: 'totalScore', width: 80, render: (v: number) => formatScore(v) },
                {
                  title: '判定',
                  dataIndex: 'dualPass',
                  width: 90,
                  render: (v: unknown) =>
                    v === true ? <span className="yj-pass">通过</span> : v === false ? <span className="yj-fail">未通过</span> : '-'
                },
                { title: '提交时间', dataIndex: 'submittedAt', width: 150, render: (v: string) => formatDateTime(v) },
                {
                  title: '操作',
                  width: 80,
                  render: (_: unknown, r: any) => <a onClick={() => nav(`/result/${r.id}`)}>查看</a>
                }
              ]}
            />
          </Section>

          {/* 学员开考进度名单（教师/管理员）：三类分组，重点让「未完成但已过阈值」的学员可见——
              按 completed 过滤会让这类人整体消失，恰恰是开考判定最需要盯的一类 */}
          {canSeeAdmission && (
            <Section title="学员开考进度名单">
              {!adm ? (
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
                  正在加载本场学员进度…
                </Typography.Paragraph>
              ) : (
                <>
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 12 }}>
                    {Object.entries(ADM_GROUPS).map(([k, g]) => (
                      <div key={k} className="yj-panel" style={{ padding: '9px 14px', minWidth: 118 }}>
                        <div style={{ fontSize: 11.5, color: 'var(--yj-muted)' }}>{g.label}</div>
                        <b style={{ fontSize: 20, color: k === 'below' ? '#C2761B' : k === 'completed' ? '#0F9D76' : '#1657D6' }}>
                          {adm.summary?.[k] ?? 0}
                        </b>
                      </div>
                    ))}
                    <div className="yj-panel" style={{ padding: '9px 14px', minWidth: 118 }}>
                      <div style={{ fontSize: 11.5, color: 'var(--yj-muted)' }}>解锁阈值</div>
                      <b style={{ fontSize: 20 }}>{formatPercent((Number(adm.threshold) || 0) / 100)}</b>
                    </div>
                  </div>
                  <DataTable
                    rowKey="userId"
                    pagination={false}
                    emptyText="本场还没有学员"
                    dataSource={[...(adm.groups?.completed || []), ...(adm.groups?.atThreshold || []), ...(adm.groups?.below || []), ...(adm.groups?.noRecord || [])]}
                    columns={[
                      { title: '学号', dataIndex: 'studentNo', width: 110, render: (v: string) => v || '—' },
                      { title: '姓名', dataIndex: 'realName', width: 100, ellipsis: true, render: (v: string) => v || '—' },
                      {
                        title: '学习进度', dataIndex: 'progress', width: 150,
                        render: (v: number, r: any) => (
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <Progress
                              percent={Math.min(100, Number(v) || 0)}
                              success={{ percent: Math.min(100, Number(adm.threshold) || 80) }}
                              size="small"
                              showInfo={false}
                              style={{ width: 70, margin: 0 }}
                            />
                            <span className="num" style={{ fontSize: 12 }}>{`${Math.round(Number(v) || 0)}%`}</span>
                            {r.stale && <span className="yj-hint" style={{ fontSize: 10.5 }}>陈旧</span>}
                          </div>
                        )
                      },
                      {
                        title: '进度分组', dataIndex: 'group', width: 132,
                        render: (g: string) => <Tag color={ADM_GROUPS[g]?.color || 'default'}>{ADM_GROUPS[g]?.label || g}</Tag>
                      },
                      {
                        title: '可否开考', dataIndex: 'unlocked', width: 96,
                        render: (v: unknown) => (v === true ? <span className="yj-pass">可开考</span> : <span className="yj-fail">待达标</span>)
                      },
                      { title: '最近学习', dataIndex: 'lastStudiedAt', width: 150, render: (v: string) => (v ? formatDateTime(v) : '-') }
                    ]}
                  />
                  <Typography.Paragraph type="secondary" style={{ fontSize: 11.5, margin: '8px 2px 0' }}>
                    名单按学习进度只读投影统计，用于排布与提醒；学员能否开考仍以开考时实时回源自学平台的结果为准（只认 unlocked=true）。
                  </Typography.Paragraph>
                </>
              )}
            </Section>
          )}
        </div>

        <div>
          <Card size="small" title="本场构成" style={{ marginBottom: 16 }}>
            {dist.map(([t, n]) => (
              <div key={t} className="yj-meta" style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>{dict('questionType', t).label}</span>
                <b>{n as number} 题</b>
              </div>
            ))}
            {(d.groups || []).length > 0 && (
              <>
                <div style={{ borderTop: '1px dashed #e6ebf4', margin: '10px 0' }} />
                {d.groups.map((g: any) => (
                  <div key={g.id} className="yj-meta" style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>{g.name}</span>
                    <b>
                      {g.weight}% · ≥{formatPercent(g.threshold)}
                    </b>
                  </div>
                ))}
              </>
            )}
          </Card>
          {/* D4：置灰之外必须能解释原因——告诉学员「我该干什么」，而不是「我被拦了」。
              教师不参加考试、管理员测试开考不校验进度：他们的 eligibility 都不是「自己的学习闸门结果」，
              直接展示会变成「教师未达标」的假象，故只在学员视角渲染。 */}
          {isStudent && elig && elig.decision === 'deny' && (
            <Alert
              type="warning"
              showIcon
              style={{ marginBottom: 12 }}
              message={`学习进度未达标：当前 ${elig.progress}%，需达 ${elig.unlockThreshold}%`}
              description={
                <div style={{ fontSize: 12, lineHeight: 1.9 }}>
                  需先在自学平台完成本课程学习，进度达到 {elig.unlockThreshold}% 后本场考试自动解锁。
                  {elig.learningUrl ? (
                    <a href={elig.learningUrl} target="_blank" rel="noreferrer" style={{ marginLeft: 6 }}>
                      前往自学平台学习 →
                    </a>
                  ) : null}
                </div>
              }
            />
          )}
          {isStudent && elig && elig.decision === 'pending' && (
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message="学习进度正在校验"
              description="暂时无法取得你的学习进度，请稍后刷新重试。校验未完成时系统不会放行，也不会判定你不合格。"
            />
          )}
          {/* 右侧操作区：学员与管理员测试账号是「开始/重新开始」，教师仍是同一位置的等宽说明按钮。
              2026-12-12：管理员仅放开作答入口用于链路测试，教师账号规则不变。 */}
          {canTakeExam ? (
            <>
              <Button
                type="primary"
                size="large"
                block
                loading={starting}
                disabled={!d.unlocked}
                onClick={start}
                title={d.unlocked ? '' : d.lockReason}
              >
                {!d.unlocked
                  ? d.lockType === 'learning_progress'
                    ? '学习进度未达标，暂不可开考'
                    : d.lockReason || '暂不可开考'
                  : isAdminTester
                    ? d.bestAttemptId
                      ? '重新开始（管理员测试）'
                      : '开始考试（管理员测试）'
                    : d.bestAttemptId
                      ? '重新开始（取最高分）'
                      : '开始考试'}
              </Button>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10 }}>
                {isAdminTester
                  ? '管理员测试开考：不校验学员学习进度，用于验证作答、交卷与判分链路；答卷按普通成绩记录并全程留痕，学员开考与统计规则不变。'
                  : '进入答题后系统将记录切屏、退出全屏、复制粘贴等行为事件（仅留痕，供教师复核）。'}
              </Typography.Paragraph>
            </>
          ) : (
            <>
              <Button type="primary" size="large" block disabled>
                教师账号不参与本场考试
              </Button>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 10 }}>
                学员开考进度见下方「学员开考进度名单」；能否开考以开考瞬间实时回源自学平台的结果为准（只认 unlocked=true）。
              </Typography.Paragraph>
            </>
          )}
        </div>
      </div>
    </PageContainer>
  );
}
