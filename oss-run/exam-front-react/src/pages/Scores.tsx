/**
 * 成绩中心（教师端）
 *
 * 解决的问题：阅卷中心只管「把分给定」，考完之后的成绩分散在分析看板与考试管理里，
 * 教师看不到「谁考了多少、哪道题扣了分」。
 *
 * 数据来源（唯一事实来源，不落新表）：
 *   attempts(status='graded') + papers + exams + users
 *   页面展示字段由后端 scores.js 组装。
 *
 * 2026-12-13：按需求下线「平台对接」展示（流程条、同步记录、推送按钮、同步列与详情同步段）。
 * 后端 /teacher/scores/push 与 push-logs 接口保留，网关与实训平台对接能力不受影响。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Button,
  Descriptions,
  Drawer,
  Input,
  Select
} from 'antd';
import { ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { endpoints } from '../api';
import { useSyncRefresh } from '../contexts/sync';
import { formatDateTime, formatPercent, formatScore } from '../utils/format';
import { PageContainer, PageLoading, Section, StatCard, DataTable } from '../components';

const TYPE_TEXT: Record<string, string> = {
  single: '单选', multiple: '多选', judge: '判断', blank: '填空', essay: '简答'
};
const LEVEL_TEXT: Record<string, string> = { excellent: '优秀', qualified: '合格', none: '未达标' };

export default function Scores() {
  const [rows, setRows] = useState<any[]>([]);
  const [summary, setSummary] = useState<any>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [examId, setExamId] = useState<string>('');
  const [keyword, setKeyword] = useState('');
  const [passed, setPassed] = useState<string>('all');
  const [exams, setExams] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);

  const [detail, setDetail] = useState<any>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  const query = useMemo(() => {
    const p = new URLSearchParams();
    if (examId) p.set('examId', examId);
    if (keyword.trim()) p.set('keyword', keyword.trim());
    if (passed !== 'all') p.set('passed', passed);
    p.set('page', String(page));
    p.set('pageSize', String(pageSize));
    return p.toString();
  }, [examId, keyword, passed, page, pageSize]);

  const load = useCallback(() => {
    setLoading(true);
    endpoints
      .teacherScores(query)
      .then((r: any) => {
        setRows(r.items || []);
        setSummary(r.summary || null);
        setTotal(r.total || 0);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  /* 服务端实时同步：学员交卷 / AI 评分 / 阅卷确认 → 成绩中心自动刷新 */
  useSyncRefresh(['exam.submitted', 'exam.graded', 'exam.ai_scored'], () => load(), 500);

  useEffect(() => {
    endpoints.exams(1, 100).then((r: any) => setExams(r.items || [])).catch(() => {});
  }, []);

  /* 筛选条件变化一律回到第 1 页，避免停留在越界页码上看到空列表 */
  const changeExam = (v?: string) => { setExamId(v || ''); setPage(1); };
  const changePassed = (v: string) => { setPassed(v); setPage(1); };
  const reset = () => { setExamId(''); setKeyword(''); setPassed('all'); setPage(1); };

  const openDetail = (attemptId: string) => {
    setDetail(null);
    setDetailOpen(true);
    endpoints.teacherScore(attemptId).then(setDetail).catch(() => {});
  };

  const s = summary || {};

  return (
    <PageContainer
      title="成绩中心"
      description="考生交卷并完成阅卷后的成绩汇总：考生信息、总分与逐题得分、双达标结论。"
      extra={<Button icon={<ReloadOutlined />} onClick={load}>刷新</Button>}
    >
      <div className="yj-kpi-row yj-kpi-5">
        <StatCard label="已出分答卷" value={s.attempts || 0} suffix="份" note={`覆盖考生 ${s.students || 0} 人`} />
        <StatCard label="平均分" value={formatScore(s.avg)} note={`中位数 ${formatScore(s.median)}`} />
        <StatCard label="最高 / 最低" value={`${formatScore(s.max)} / ${formatScore(s.min)}`} note="按答卷聚合" />
        <StatCard label="双达标通过率" value={formatPercent(s.passRate)} color="#0F9D76" note="总分与知识点组均达标为通过" />
        <StatCard label="优秀率（≥85）" value={formatPercent(s.excellentRate)} color="#C89B3C" note="等级 excellent" />
      </div>

      <Section>
        <div className="yj-toolbar" style={{ marginBottom: 10 }}>
          <Select
            allowClear
            showSearch
            placeholder="全部考试"
            style={{ width: 280 }}
            value={examId || undefined}
            onChange={changeExam}
            optionFilterProp="label"
            options={exams.map((e: any) => ({ value: e.id, label: e.title }))}
          />
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: '#8A97A8' }} />}
            placeholder="姓名 / 学号 / 账号"
            style={{ width: 200 }}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onPressEnter={() => { setPage(1); load(); }}
          />
          <Select
            style={{ width: 140 }}
            value={passed}
            onChange={changePassed}
            options={[
              { value: 'all', label: '全部结论' },
              { value: 'true', label: '双达标' },
              { value: 'false', label: '未达标' }
            ]}
          />
          <Button onClick={() => { setPage(1); load(); }}>查询</Button>
          <Button type="text" onClick={reset}>重置</Button>
        </div>

        <DataTable
          rowKey="attemptId"
          loading={loading}
          dataSource={rows}
          pagination={{
            current: page,
            pageSize,
            total,
            showSizeChanger: true,
            showTotal: (t: number) => `共 ${t} 条`,
            onChange: (p: number, ps: number) => { setPage(p); setPageSize(ps); }
          }}
          emptyText="暂无已生效成绩，交卷并完成阅卷后会出现在这里"
          columns={[
            {
              title: '考生',
              dataIndex: 'realName',
              width: 160,
              render: (_: any, r: any) => (
                <div>
                  <div className="yj-cell-t">{r.realName || '-'}</div>
                  <div className="yj-cell-s">{r.studentNo || r.userAccount || r.userId}</div>
                </div>
              )
            },
            {
              title: '考试 / 课程',
              dataIndex: 'examTitle',
              ellipsis: true,
              render: (_: any, r: any) => (
                <div>
                  <div className="yj-cell-t">{r.examTitle}</div>
                  <div className="yj-cell-s">{r.courseName || '-'}</div>
                </div>
              )
            },
            {
              title: '总分',
              dataIndex: 'totalScore',
              width: 110,
              render: (_: any, r: any) => (
                <span className="num">
                  <b style={{ fontSize: 14 }}>{formatScore(r.totalScore)}</b>
                  <span style={{ color: '#8A97A8', fontSize: 11 }}> / {formatScore(r.fullScore)}</span>
                </span>
              )
            },
            {
              title: '客观 / 主观',
              width: 108,
              render: (_: any, r: any) => (
                <span className="num" style={{ fontSize: 11.5, color: '#415066' }}>
                  {formatScore(r.objectiveScore)} / {formatScore(r.essayScore)}
                </span>
              )
            },
            {
              title: '双达标',
              dataIndex: 'dualPass',
              width: 88,
              render: (v: boolean) => <span className={`yj-badge ${v ? 'ok' : 'bad'}`}>{v ? '通过' : '未通过'}</span>
            },
            {
              title: '等级',
              dataIndex: 'level',
              width: 82,
              render: (v: string) => (
                <span className={`yj-badge ${v === 'excellent' ? 'gold' : v === 'qualified' ? 'ok' : 'bad'}`}>
                  {LEVEL_TEXT[v] || v}
                </span>
              )
            },
            {
              title: '交卷时间',
              dataIndex: 'submittedAt',
              width: 140,
              render: (v: string) => <span style={{ fontSize: 11.5 }}>{formatDateTime(v)}</span>
            },
            {
              title: '操作',
              width: 76,
              fixed: 'right',
              render: (_: any, r: any) => (
                <Button type="link" size="small" style={{ padding: 0 }} onClick={() => openDetail(r.attemptId)}>
                  详情
                </Button>
              )
            }
          ]}
        />
      </Section>

      {/* 成绩详情：考生信息 + 分数构成 + 逐题得分 + 同步状态 */}
      <Drawer
        title="成绩详情"
        width={760}
        open={detailOpen}
        onClose={() => setDetailOpen(false)}
        destroyOnClose
      >
        {!detail && <PageLoading tip="正在加载成绩…" minHeight={240} />}
        {detail && (
          <div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
              <span style={{ fontSize: 17, fontWeight: 600 }}>{detail.student.realName}</span>
              <span style={{ fontSize: 12, color: '#8A97A8' }}>
                {detail.student.studentNo || detail.student.account || detail.student.userId}
              </span>
              <span className={`yj-badge ${detail.score.dualPass ? 'ok' : 'bad'}`} style={{ marginLeft: 'auto' }}>
                {detail.score.dualPass ? '双达标通过' : '未达标'}
              </span>
              {detail.score.dualPass && (
                <span className={`yj-badge ${detail.score.level === 'excellent' ? 'gold' : ''}`}>
                  {LEVEL_TEXT[detail.score.level] || detail.score.level}
                </span>
              )}
            </div>
            <div style={{ fontSize: 12, color: '#6B7A90', marginBottom: 14 }}>
              {detail.exam.examTitle} · {detail.exam.courseName || '-'}
            </div>

            <Descriptions size="small" column={2} style={{ marginBottom: 14 }}>
              <Descriptions.Item label="班级">{detail.student.classId || '-'}</Descriptions.Item>
              <Descriptions.Item label="组织">{detail.student.organizationId || '-'}</Descriptions.Item>
              <Descriptions.Item label="交卷时间">{formatDateTime(detail.behavior.submittedAt)}</Descriptions.Item>
              <Descriptions.Item label="用时">{detail.behavior.durationMin ? `${detail.behavior.durationMin} 分钟` : '-'}</Descriptions.Item>
              <Descriptions.Item label="作答留痕">{detail.behavior.eventCount} 次行为事件</Descriptions.Item>
              <Descriptions.Item label="双达标">{detail.score.dualPass ? '通过' : '未达标'}</Descriptions.Item>
            </Descriptions>

            <div className="yj-sc-mini-row">
              <div><span>总分</span><b>{formatScore(detail.score.totalScore)}</b><i>/ {formatScore(detail.score.fullScore)}</i></div>
              <div><span>客观题</span><b>{formatScore(detail.score.objectiveScore)}</b></div>
              <div><span>主观题</span><b>{formatScore(detail.score.essayScore)}</b></div>
              <div><span>及格线</span><b>{formatScore(detail.score.passLine)}</b></div>
            </div>

            {(detail.score.groups || []).length > 0 && (
              <div style={{ margin: '4px 0 14px' }}>
                <div className="yj-subhead">分组得分（双达标要求每组均达阈值）</div>
                {(detail.score.groups || []).map((g: any) => {
                  const rate = Math.min(100, Math.round((g.rate || 0) * 100));
                  const th = Math.round((g.threshold || 0) * 100);
                  return (
                    <div key={g.id} style={{ marginBottom: 10 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
                        <span style={{ fontSize: 12, color: '#415066', flex: 1 }}>{g.name}</span>
                        <b className="num" style={{ fontSize: 12.5, color: g.passed ? '#0F9D76' : '#C2761B' }}>
                          {formatScore(g.score)} / {formatScore(g.full)}
                        </b>
                        <span style={{ fontSize: 10.5, color: '#A3B0C2' }}>≥{th}%</span>
                      </div>
                      <div className="yj-group-track" style={{ maxWidth: 'none', height: 8 }}>
                        <div className="yj-group-fill" style={{ width: `${rate}%`, background: g.passed ? '#0F9D76' : '#C2761B' }} />
                        <div className="yj-group-threshold" style={{ left: `${th}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <Section title="逐题得分">
              <DataTable
                rowKey="qid"
                pagination={false}
                dataSource={detail.questions || []}
                emptyText="该答卷没有逐题得分记录"
                columns={[
                  { title: '#', dataIndex: 'no', width: 44 },
                  { title: '题型', dataIndex: 'type', width: 62, render: (v: string) => TYPE_TEXT[v] || v },
                  { title: '题干', dataIndex: 'stem', ellipsis: true },
                  { title: '知识点', dataIndex: 'groupName', width: 100, render: (v: string) => v || '-' },
                  {
                    title: '得分',
                    dataIndex: 'awarded',
                    width: 92,
                    render: (_: any, q: any) => (
                      <span className="num"><b>{formatScore(q.awarded)}</b><span style={{ color: '#8A97A8', fontSize: 11 }}> / {formatScore(q.full)}</span></span>
                    )
                  },
                  {
                    title: '结果',
                    dataIndex: 'level',
                    width: 84,
                    render: (_: any, q: any) => {
                      if (q.type === 'essay') return <span className="yj-badge pri">已评阅</span>;
                      if (q.correct) return <span className="yj-badge ok">正确</span>;
                      if (q.level === 'partial') return <span className="yj-badge warn">部分得分</span>;
                      return <span className="yj-badge bad">{q.answered ? '错误' : '未作答'}</span>;
                    }
                  }
                ]}
              />
            </Section>
          </div>
        )}
      </Drawer>
    </PageContainer>
  );
}
