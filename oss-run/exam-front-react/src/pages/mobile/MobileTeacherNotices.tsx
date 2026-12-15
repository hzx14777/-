/**
 * 教师端：消息通知中心（接收管理员推送的考试异常预警 + 学员错题重写逾期提醒，一键已读跟进）
 */
import { useEffect, useState } from 'react';
import { App as AntApp } from 'antd';
import {
  AlertFilled,
  CheckCircleOutlined,
  ClockCircleFilled
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { formatDateTime } from '../../utils/format';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';

export default function MobileTeacherNotices() {
  const { message } = AntApp.useApp();
  const [data, setData] = useState<any>(null);
  const [filter, setFilter] = useState<'all' | 'exam_anomaly' | 'wrong_overdue'>('all');

  const load = () => endpoints.v2TeacherNotices().then(setData).catch(() => {});

  useEffect(() => {
    load();
  }, []);

  if (!data) return <PageLoading tip="正在加载消息通知…" minHeight={280} />;

  const all: any[] = data.items || [];
  const items = filter === 'all' ? all : all.filter((x) => x.type === filter);
  const unreadCount = all.filter((x) => !x.read).length;

  const markRead = async (id: string) => {
    await endpoints.v2ReadTeacherNotice(id);
    message.success('已标记为已读跟进');
    load();
  };

  return (
    <>
      <div className="m-card" style={{ padding: '14px 15px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800, color: '#1c2434' }}>通知中心</div>
            <div style={{ fontSize: 12, color: '#8a97ad', marginTop: 2 }}>
              汇总异常考试预警与错题逾期提醒，点击即可标记跟进
            </div>
          </div>
          <span className={`kb-tag ${unreadCount > 0 ? 'red' : 'mint'}`}>
            {unreadCount > 0 ? `${unreadCount} 条未读` : '全部已读'}
          </span>
        </div>
      </div>

      <div className="m-chips" style={{ marginTop: 12 }}>
        {(
          [
            ['all', `全部 ${all.length}`],
            ['exam_anomaly', '考试异常预警'],
            ['wrong_overdue', '错题重写逾期']
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={`m-chip${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>
            {label}
          </button>
        ))}
      </div>

      {items.length === 0 ? (
        <div className="m-card" style={{ padding: '28px 16px' }}>
          <PageEmpty description="暂时没有通知消息" />
        </div>
      ) : (
        items.map((n) => {
          const isAnomaly = n.type === 'exam_anomaly';
          return (
            <article
              key={n.id}
              className="kb-exam-item"
              style={{
                cursor: 'default',
                borderColor: n.read ? '#edf1f8' : isAnomaly ? '#ffccc7' : '#ffe58f',
                opacity: n.read ? 0.8 : 1
              }}
            >
              <div className="kb-exam-top">
                <span className={`kb-tag ${isAnomaly ? 'red' : 'orange'}`}>
                  {isAnomaly ? <AlertFilled style={{ marginRight: 3 }} /> : <ClockCircleFilled style={{ marginRight: 3 }} />}
                  {isAnomaly ? '考试异常预警' : '错题逾期'}
                </span>
                <h4 className="kb-exam-title">{n.title}</h4>
                {!n.read && <span className="kb-tag blue">未读</span>}
              </div>

              <div style={{ marginTop: 8, fontSize: 13, lineHeight: 1.6, color: '#3b4a62' }}>
                {n.content}
              </div>

              <div className="kb-exam-meta">
                {n.studentName && <span>学员：{n.studentName}</span>}
                {n.sourceLabel && <span>来源：{n.sourceLabel}</span>}
              </div>

              <div className="kb-exam-foot">
                <span className="kb-exam-time">{formatDateTime(n.createdAt)}</span>
                {!n.read ? (
                  <button type="button" className="kb-pill-btn pri" onClick={() => markRead(n.id)}>
                    <CheckCircleOutlined />
                    <span>标记已跟进</span>
                  </button>
                ) : (
                  <span style={{ fontSize: 12, color: '#0eb58d', fontWeight: 600 }}>已跟进</span>
                )}
              </div>
            </article>
          );
        })
      )}
    </>
  );
}
