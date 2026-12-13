/**
 * 移动端考试大厅（方案 A · 四宫格首页）
 *
 * 与 PC 版共用 /api/v1/hall 的同一份数据与同一套判定字段（unlocked / lockReason / bestScore…），
 * 差异在信息结构：
 * - 顶栏不放「☰ + 面包屑」，改为外壳里的「问候 + 身份」；
 * - 跳转靠页内的 2×2 宫格（待完成 / 错题本 / 最近成绩 / 全部功能）+ 底部 Tab，用户不用先打开抽屉；
 * - 公告与搜索放在宫格之上，先把「要考试了」和「找某场考试」两件事解决；
 * - 卡片收敛成「标题 + 一行要点 + 一个主操作」，4 行元信息不再一次铺开。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from 'antd';
import {
  AimOutlined,
  AppstoreOutlined,
  ArrowRightOutlined,
  BookOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  LockOutlined,
  PlayCircleOutlined,
  SafetyCertificateOutlined,
  SearchOutlined,
  SettingOutlined,
  TrophyOutlined
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { endpoints } from '../../api';
import { formatDateTime, formatScore } from '../../utils/format';
import { StatusTag } from '../../components';
import PageLoading from '../../components/PageLoading';
import PageEmpty from '../../components/PageEmpty';
import { useSession } from '../../contexts/session';
import { useMobileNav } from '../../layouts/mobileNav';

const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'todo', label: '待完成' },
  { key: 'done', label: '已完成' },
  { key: 'locked', label: '未解锁' }
] as const;

type FilterKey = (typeof FILTERS)[number]['key'];

/** 公告关闭状态：按「内容」记住，换了一条新提醒还会再出现 */
const NOTICE_KEY = 'yj_mobile_notice_closed';

function readClosedNotice(): string {
  try {
    return window.localStorage.getItem(NOTICE_KEY) || '';
  } catch {
    return '';
  }
}

function remainText(endAt?: string, now = Date.now()): string | null {
  if (!endAt) return null;
  const ms = new Date(endAt).getTime() - now;
  if (Number.isNaN(ms) || ms <= 0) return null;
  const d = Math.floor(ms / 86400000);
  const h = Math.floor((ms % 86400000) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  return `${m} 分`;
}

function cardState(e: any): 'todo' | 'done' | 'locked' {
  if (e.ongoingAttemptId) return 'todo';
  if (e.bestScore !== null && e.bestScore !== undefined) return 'done';
  return e.unlocked ? 'todo' : 'locked';
}

interface Entry {
  key: string;
  label: string;
  sub: string;
  icon: ReactNode;
  tone: 'blue' | 'mint' | 'sand' | 'lilac';
  onClick: () => void;
}

export default function MobileHall() {
  const [d, setD] = useState<any>(null);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [now, setNow] = useState(Date.now());
  const [q, setQ] = useState('');
  const [closedNotice, setClosedNotice] = useState<string>(readClosedNotice);

  /** 哪些卡片的「解锁条件」被展开：默认只留一行，避免 6 张未解锁卡把列表拉得很长 */
  const [openLock, setOpenLock] = useState<Record<string, boolean>>({});
  const nav = useNavigate();
  const { hasPerm } = useSession();
  const { open: openNav } = useMobileNav();
  const listTopRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    endpoints.hall().then(setD).catch(() => {});
  }, []);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);

  const exams = useMemo<any[]>(() => d?.exams || [], [d]);

  /** 搜索先在全集上过滤，筛选与计数都基于搜索结果，避免「显示 1 条但写全部 5」 */
  const matched = useMemo(() => {
    const kw = q.trim();
    if (!kw) return exams;
    return exams.filter((e) => `${e.title || ''}${e.courseName || ''}`.includes(kw));
  }, [exams, q]);

  const buckets = useMemo(() => {
    const todo = matched.filter((e) => cardState(e) === 'todo');
    const done = matched.filter((e) => e.bestScore !== null && e.bestScore !== undefined);
    const locked = matched.filter((e) => cardState(e) === 'locked');
    return { all: matched, todo, done, locked } as Record<FilterKey, any[]>;
  }, [matched]);

  /** 全集统计：宫格与公告描述的是「我的全部考试」，不该被搜索词改写 */
  const totals = useMemo(
    () => ({
      todo: exams.filter((e) => cardState(e) === 'todo').length,
      done: exams.filter((e) => e.bestScore !== null && e.bestScore !== undefined).length
    }),
    [exams]
  );

  const featured = useMemo(() => {
    if (!exams.length) return null;
    return (
      exams.find((e) => e.ongoingAttemptId) ||
      exams.find((e) => e.unlocked && (e.bestScore === null || e.bestScore === undefined) && !e.pendingAttemptId) ||
      exams.find((e) => e.unlocked && e.bestPassed === false) ||
      exams.find((e) => e.unlocked) ||
      null
    );
  }, [exams]);

  /** 最近一次有成绩的考试：宫格「最近成绩」直接用它的答卷页 */
  const lastScored = useMemo(
    () => exams.find((e) => e.bestAttemptId && e.bestScore !== null && e.bestScore !== undefined) || null,
    [exams]
  );

  /** 公告：只描述真实数据（进行中 / 最近开考 / 最近截止），不编造通知内容 */
  const notice = useMemo(() => {
    if (!featured) return null;
    if (featured.ongoingAttemptId) {
      const left = remainText(featured.endAt, now);
      return { label: '进行中', head: `「${featured.title}」正在作答`, time: left ? `剩余 ${left}` : '' };
    }
    if (featured.startAt && new Date(featured.startAt).getTime() > now) {
      return { label: '开考提醒', head: `「${featured.title}」将于`, time: `${formatDateTime(featured.startAt)} 统一开考` };
    }
    if (featured.endAt) {
      return { label: '截止提醒', head: `「${featured.title}」截止`, time: formatDateTime(featured.endAt) };
    }
    return { label: '公告', head: `本学期共 ${exams.length} 场考试，${totals.todo} 场待完成`, time: '' };
  }, [featured, now, exams.length, totals.todo]);

  const noticeKey = notice ? `${notice.head}${notice.time}` : '';
  const showNotice = !!notice && closedNotice !== noticeKey;

  const closeNotice = () => {
    if (!notice) return;
    setClosedNotice(noticeKey);
    try {
      window.localStorage.setItem(NOTICE_KEY, noticeKey);
    } catch {
      /* 隐私模式下写不进去就算了，不影响关掉这一次 */
    }
  };

  const list = buckets[filter];
  const searching = q.trim().length > 0;

  /** 宫格跳到列表：切换筛选并滚到筛选条，避免用户以为「点了没反应」 */
  const goList = (f: FilterKey) => {
    setFilter(f);
    window.requestAnimationFrame(() => listTopRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };

  const remain = featured ? remainText(featured.endAt, now) : null;

  /** 宫格：三格常用入口 + 一格全部功能；按权限挑，学员与管理员各取所需 */
  const entries = useMemo<Entry[]>(() => {
    const out: Entry[] = [];

    if (featured?.ongoingAttemptId) {
      out.push({
        key: 'resume',
        label: '继续答题',
        sub: remain ? `剩 ${remain}` : '答案已自动保存',
        icon: <PlayCircleOutlined />,
        tone: 'blue',
        onClick: () => nav(`/answer/${featured.ongoingAttemptId}`)
      });
    } else {
      out.push({
        key: 'todo',
        label: '待完成考试',
        sub: `${totals.todo} 场待完成`,
        icon: <ClockCircleOutlined />,
        tone: 'blue',
        onClick: () => goList('todo')
      });
    }

    if (hasPerm('wrongbook:manage')) {
      out.push({
        key: 'wrong',
        label: '错题本',
        sub: '复习错题与解析',
        icon: <BookOutlined />,
        tone: 'mint',
        onClick: () => nav('/wrong')
      });
    } else if (hasPerm('exam:manage')) {
      out.push({
        key: 'manage',
        label: '考试管理',
        sub: '发布与监控',
        icon: <SettingOutlined />,
        tone: 'mint',
        onClick: () => nav('/manage')
      });
    }

    if (!hasPerm('wrongbook:manage') && hasPerm('stats:read')) {
      out.push({
        key: 'scores',
        label: '成绩中心',
        sub: '考生成绩与明细',
        icon: <TrophyOutlined />,
        tone: 'sand',
        onClick: () => nav('/scores')
      });
    } else {
      out.push({
        key: 'last',
        label: '最近成绩',
        sub: lastScored && Number(lastScored.bestScore) > 0 ? `最高 ${formatScore(lastScored.bestScore)} 分` : '查看全部成绩',
        icon: <TrophyOutlined />,
        tone: 'sand',
        onClick: () => (lastScored ? nav(`/result/${lastScored.bestAttemptId}`) : goList('done'))
      });
    }

    out.push({
      key: 'all',
      label: '全部功能',
      sub: '所有页面入口',
      icon: <AppstoreOutlined />,
      tone: 'lilac',
      onClick: openNav
    });

    return out;
  }, [featured, remain, totals.todo, hasPerm, lastScored, nav, openNav]);

  if (!d) return <PageLoading tip="正在加载考试列表…" minHeight={280} />;

  const s = d.stats || {};

  /** 卡片主操作：与 PC 同一套状态映射，避免「能点但进不去」 */
  const primary = (e: any): { label: string; to: string; icon: JSX.Element; primary: boolean } => {
    if (e.ongoingAttemptId) return { label: '继续答题', to: `/answer/${e.ongoingAttemptId}`, icon: <PlayCircleOutlined />, primary: true };
    if (e.pendingAttemptId) return { label: '待确认成绩', to: `/result/${e.pendingAttemptId}`, icon: <TrophyOutlined />, primary: false };
    if (e.bestAttemptId && (e.bestScore !== null && e.bestScore !== undefined))
      return { label: '查看成绩', to: `/result/${e.bestAttemptId}`, icon: <TrophyOutlined />, primary: false };
    if (e.unlocked) return { label: '进入考试', to: `/exam/${e.id}`, icon: <ArrowRightOutlined />, primary: true };
    return { label: '未解锁', to: `/exam/${e.id}`, icon: <LockOutlined />, primary: false };
  };

  return (
    <>
      {showNotice && notice && (
        <div className="m-notice">
          <span className="m-notice-tag">{notice.label}</span>
          <p>
            {notice.head}
            {notice.time && <b className="m-notice-time">{notice.time}</b>}
          </p>
          <button type="button" className="m-notice-x" aria-label="关闭提醒" onClick={closeNotice}>
            <CloseOutlined />
          </button>
        </div>
      )}

      <div className="m-search">
        <SearchOutlined />
        <input
          type="search"
          value={q}
          onChange={(ev) => setQ(ev.target.value)}
          placeholder="搜索考试名称、课程"
          aria-label="搜索考试"
        />
        {q && (
          <button type="button" className="m-search-x" aria-label="清空搜索" onClick={() => setQ('')}>
            <CloseOutlined />
          </button>
        )}
      </div>

      <div className="m-grid">
        {entries.map((en) => (
          <button key={en.key} type="button" className="m-tile" onClick={en.onClick}>
            <span className="m-tile-txt">
              <b>{en.label}</b>
              <i>{en.sub}</i>
            </span>
            <span className={`m-tile-ic tone-${en.tone}`}>{en.icon}</span>
          </button>
        ))}
      </div>

      <div className="m-hall-head">
        <h3>{searching ? '搜索结果' : featured?.ongoingAttemptId ? '进行中的考试' : '接下来要考'}</h3>
        <span>{searching ? `命中 ${matched.length} 场` : `共 ${exams.length} 场`}</span>
      </div>

      {/* 搜索时先收起主视觉卡，避免「搜出来一条却顶着另一场考试」 */}
      {featured && !searching && (
        <div className="m-hero">
          <div className="m-hero-eyebrow">
            <StatusTag kind="examType" value={featured.type} />
            <span>{featured.ongoingAttemptId ? '答题进行中' : featured.bestPassed ? '可重考提分' : '下一场待完成'}</span>
          </div>
          <h2>{featured.title}</h2>
          <div className="m-hero-meta">
            <span>
              <BookOutlined />
              {featured.questionCount} 题 / {formatScore(featured.totalScore)} 分
            </span>
            <span>
              <ClockCircleOutlined />
              {featured.duration} 分钟
            </span>
            <span>
              <AimOutlined />
              及格线 {formatScore(featured.passLine)}
            </span>
            <span>
              <SafetyCertificateOutlined />
              知识点组 {featured.groups?.length ?? 0} 个
            </span>
          </div>
          <div className="m-hero-foot">
            <div className="m-hero-count">
              {remain ? (
                <>
                  距截止还有 <b>{remain}</b>
                </>
              ) : (
                <>
                  已考 <b>{featured.attemptCount ?? 0} 次</b>
                </>
              )}
            </div>
            {featured.ongoingAttemptId ? (
              <Button type="primary" size="small" icon={<PlayCircleOutlined />} onClick={() => nav(`/answer/${featured.ongoingAttemptId}`)}>
                继续答题
              </Button>
            ) : (
              <Button type="primary" size="small" icon={<ArrowRightOutlined />} onClick={() => nav(`/exam/${featured.id}`)}>
                进入详情
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="m-chips m-chips-hall" ref={listTopRef}>
        {FILTERS.map((f) => (
          <button key={f.key} type="button" className={`m-chip${filter === f.key ? ' on' : ''}`} onClick={() => setFilter(f.key)}>
            {f.label} {buckets[f.key].length}
          </button>
        ))}
      </div>

      {list.length === 0 ? (
        <PageEmpty
          description={q ? `没有找到「${q}」相关的考试` : filter === 'all' ? '暂无可参加的考试' : '该分类下暂无考试'}
        />
      ) : (
        list.map((e) => {
          const st = cardState(e);
          const passed = !!e.bestPassed;
          const barColor = passed ? '#0F9D76' : e.bestScore !== null && e.bestScore !== undefined ? '#C89B3C' : st === 'locked' ? '#CBD5E3' : '#1657D6';
          const act = primary(e);
          return (
            <div
              key={e.id}
              className="m-exam-card"
              style={{ ['--m-bar' as any]: barColor }}
              role="button"
              tabIndex={0}
              onClick={() => nav(`/exam/${e.id}`)}
              onKeyDown={(ev) => ev.key === 'Enter' && nav(`/exam/${e.id}`)}
            >
              <div className="m-exam-head">
                <h3>{e.title}</h3>
                <span className={`m-badge ${passed ? 'ok' : e.bestScore !== null && e.bestScore !== undefined ? 'warn' : st === 'locked' ? '' : 'pri'}`}>
                  {passed ? '已达标' : e.bestScore !== null && e.bestScore !== undefined ? '未达标' : st === 'locked' ? '未解锁' : '待完成'}
                </span>
              </div>

              {/* 一行要点：题量 / 总分 / 时长 / 及格线，把 4 行元信息压成 1 行 */}
              <div className="m-exam-meta">
                {e.questionCount} 题 · {formatScore(e.totalScore)} 分 · {e.duration} 分钟 · 及格线 {formatScore(e.passLine)}
                {e.bestScore !== null && e.bestScore !== undefined ? ` · 最高 ${formatScore(e.bestScore)}` : ''}
                {e.ongoingAttemptId ? ' · 作答中' : ''}
              </div>

              {!e.unlocked && e.lockReason && (
                <div
                  className={`m-lock${openLock[e.id] ? ' open' : ''}`}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setOpenLock((prev) => ({ ...prev, [e.id]: !prev[e.id] }));
                  }}
                >
                  <LockOutlined />
                  <span>{e.lockReason}</span>
                  {String(e.lockReason).length > 24 && <i>{openLock[e.id] ? '收起' : '详情'}</i>}
                </div>
              )}

              <div className="m-exam-foot">
                <span className="sp">
                  {e.endAt ? `截止 ${formatDateTime(e.endAt)}` : e.publishedAt ? `发布 ${formatDateTime(e.publishedAt)}` : ''}
                </span>
                <Button
                  size="middle"
                  type={act.primary ? 'primary' : 'default'}
                  icon={act.icon}
                  disabled={!e.unlocked && !e.ongoingAttemptId}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    nav(act.to);
                  }}
                >
                  {act.label}
                </Button>
              </div>
            </div>
          );
        })
      )}

      <p className="m-hint" style={{ margin: '12px 2px 0', textAlign: 'center' }}>
        共 {exams.length} 场考试 · {s.done ?? buckets.done.length} 场已出分 · 入口按角色权限展示
      </p>
    </>
  );
}
