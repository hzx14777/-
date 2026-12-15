/**
 * 管理员端：分考试统计 AI 异常分析 & 科学处置流程线详情（可点击单条查看并核实推送教师）
 */
import { useEffect, useState } from 'react';
import { App as AntApp, Drawer, Select } from 'antd';
import {
  AlertFilled,
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleOutlined,
  LineChartOutlined,
  SendOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

export default function MobileAnomalies() {
  const { message } = AntApp.useApp();
  const [examId, setExamId] = useState<string>('ALL');
  const [data, setData] = useState<any>(null);
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending_confirm' | 'sent_to_teacher' | 'dismissed'>('all');
  const [detail, setDetail] = useState<any>(null);
  const [busyId, setBusyId] = useState<string>('');

  const load = (eid = examId) => endpoints.v2AdminAnomalies(eid).then(setData).catch(() => {});

  useEffect(() => {
    load(examId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [examId]);

  if (!data) return <PageLoading tip="正在加载 AI 异常分析…" minHeight={280} />;

  const exams: any[] = data.exams || [];
  const s = data.summary || {};
  const t = data.telemetry || {};
  const all: any[] = data.items || [];
  const items = statusFilter === 'all' ? all : all.filter((x) => x.status === statusFilter);

  const handleAction = async (item: any, action: 'send_teacher' | 'dismiss') => {
    setBusyId(item.id);
    try {
      await endpoints.v2ConfirmAnomaly(item.id, { action });
      message.success(
        action === 'send_teacher'
          ? `已确认并经消息队列推送给教师（${item.teacherName || '对应导员'}）`
          : '已标记为正常，忽略本次预警'
      );
      setDetail(null);
      load(examId);
    } finally {
      setBusyId('');
    }
  };

  return (
    <>
      {/* 考场行为监测大盘（内置美观下拉选择考核场次） */}
      <section className="kb-me-hero">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
          <span style={{ fontSize: 15, fontWeight: 800 }}>
            <LineChartOutlined style={{ marginRight: 6 }} />
            考场行为监测
          </span>
        </div>

        <div style={{ marginBottom: 12 }}>
          <Select
            value={examId}
            onChange={(v) => setExamId(v)}
            style={{ width: '100%' }}
            size="large"
            options={[
              {
                value: 'ALL',
                label: `全部考试（共 ${exams.reduce((acc, e) => acc + (e.totalCount || 0), 0)} 例）`
              },
              ...exams.map((ex) => ({
                value: ex.id,
                label: `${ex.title}（异常 ${ex.totalCount} 例）`
              }))
            ]}
          />
        </div>

        <div className="zm-grid4">
          <div className="zm-mini"><b>{t.totalEvents || 0}</b><span>行为记录</span></div>
          <div className="zm-mini"><b>{s.pendingConfirm || 0}</b><span>待确认</span></div>
          <div className="zm-mini"><b>{t.switchScreenTotal || 0}</b><span>累计切屏</span></div>
          <div className="zm-mini"><b>{t.abnormalRate ?? 0}%</b><span>异常率</span></div>
        </div>
      </section>

      {/* 异常类型分布 */}
      {(t.byType || []).length > 0 && (
        <div className="m-card">
          <div className="m-card-title">异常类型分布</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
            {t.byType.map((b: any) => (
              <div
                key={b.type}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 12px',
                  borderRadius: 10,
                  background: '#f5f8ff'
                }}
              >
                <span style={{ fontSize: 12.5, color: '#4b5563', fontWeight: 600 }}>{b.label}</span>
                <b style={{ fontSize: 15, color: '#1677ff' }}>{b.count} 例</b>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 状态筛选 */}
      <div className="m-chips" style={{ marginTop: 10 }}>
        {(
          [
            ['all', `全部 ${all.length}`],
            ['pending_confirm', `待确认 ${s.pendingConfirm || 0}`],
            ['sent_to_teacher', `已推教师 ${s.sentToTeacher || 0}`],
            ['dismissed', `已忽略 ${s.dismissed || 0}`]
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${statusFilter === k ? ' on' : ''}`} onClick={() => setStatusFilter(k)}>
            {label}
          </button>
        ))}
      </div>

      {/* 精简异常卡片（点击查看完整证据与流程线） */}
      {items.length === 0 ? (
        <div className="m-card" style={{ padding: '24px 16px' }}>
          <PageEmpty description="当前考试与状态下暂无异常记录" />
        </div>
      ) : (
        items.map((it) => {
          const isPending = it.status === 'pending_confirm';
          return (
            <article key={it.id} className="kb-exam-item" style={{ cursor: 'pointer' }} onClick={() => setDetail(it)}>
              <div className="kb-exam-top">
                <span className={`kb-tag ${it.riskLevel === 'high' ? 'red' : 'orange'}`}>
                  <AlertFilled style={{ marginRight: 3 }} />
                  {it.riskLevel === 'high' ? '高风险' : '中风险'}
                </span>
                <h4 className="kb-exam-title">
                  {it.studentName}（{it.studentNo}）
                </h4>
                <span className={`kb-tag ${isPending ? 'orange' : it.status === 'sent_to_teacher' ? 'mint' : 'gray'}`}>
                  {isPending ? '待确认' : it.status === 'sent_to_teacher' ? '已推教师' : '已忽略'}
                </span>
              </div>
              <div className="kb-exam-meta">
                <span>{it.examTitle}</span>
                <span>{(it.flags || []).map((f: any) => f.label).join(' · ')}</span>
              </div>
              <div className="kb-exam-foot">
                <span className="kb-exam-time">{it.teacherName || '陈立群'}</span>
                <span style={{ fontSize: 12, color: '#1677ff', fontWeight: 700 }}>详情 ›</span>
              </div>
            </article>
          );
        })
      )}

      {/* 异常详情与科学流程线抽屉 */}
      <Drawer
        open={!!detail}
        onClose={() => setDetail(null)}
        placement="bottom"
        height="82vh"
        title={detail ? `${detail.studentName} · 异常行为核实` : ''}
        styles={{ body: { padding: '14px 16px 24px', background: '#f5f7fa' } }}
      >
        {detail && (
          <>
            <div className="m-card">
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 8 }}>AI 异常行为证据</div>
              <div style={{ background: '#fef2f2', borderRadius: 10, padding: '10px 12px', fontSize: 13, lineHeight: 1.6, color: '#7f1d1d' }}>
                {detail.aiSummary}
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                {(detail.flags || []).map((f: any) => (
                  <span key={f.code} className="kb-tag red">
                    {f.label}：{f.detail}
                  </span>
                ))}
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6, marginTop: 10, textAlign: 'center' }}>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#1677ff' }}>{detail.metrics?.durationSec}秒</b>
                  <span style={{ fontSize: 10.5, color: '#6b788e' }}>作答用时</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#ef4444' }}>{detail.metrics?.switchCount}次</b>
                  <span style={{ fontSize: 10.5, color: '#6b788e' }}>切屏次数</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#f97316' }}>{Math.round((detail.metrics?.sameOptionRatio || 0) * 100)}%</b>
                  <span style={{ fontSize: 10.5, color: '#6b788e' }}>同选占比</span>
                </div>
                <div style={{ background: '#f5f8ff', borderRadius: 8, padding: '8px 4px' }}>
                  <b style={{ display: 'block', fontSize: 14, color: '#111827' }}>{detail.metrics?.essayAvgLen}字</b>
                  <span style={{ fontSize: 10.5, color: '#6b788e' }}>论述均长</span>
                </div>
              </div>
            </div>

            <div className="m-card">
              <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 10 }}>异常处置流程线</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {(detail.timeline || []).map((step: any, i: number) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <span style={{ color: step.done ? '#10b981' : '#cbd5e1', fontSize: 16, marginTop: 1 }}>
                      {step.done ? <CheckCircleFilled /> : <ClockCircleOutlined />}
                    </span>
                    <div>
                      <div style={{ fontSize: 13.5, fontWeight: 700, color: step.done ? '#111827' : '#8c98ad' }}>{step.step}</div>
                      <div style={{ fontSize: 12, color: '#6b788e', marginTop: 2 }}>{step.desc}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {detail.status === 'pending_confirm' && (
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: 10 }}>
                <button
                  type="button"
                  className="kb-pill-btn gray"
                  style={{ height: 44, justifyContent: 'center', fontSize: 14 }}
                  disabled={busyId === detail.id}
                  onClick={() => handleAction(detail, 'dismiss')}
                >
                  <CloseCircleOutlined />
                  <span>误报忽略</span>
                </button>
                <button
                  type="button"
                  className="kb-pill-btn pri"
                  style={{ height: 44, justifyContent: 'center', fontSize: 14 }}
                  disabled={busyId === detail.id}
                  onClick={() => handleAction(detail, 'send_teacher')}
                >
                  <SendOutlined />
                  <span>确认推送教师</span>
                </button>
              </div>
            )}
          </>
        )}
      </Drawer>
    </>
  );
}
