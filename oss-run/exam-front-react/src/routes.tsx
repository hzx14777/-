/**
 * 统一路由与菜单配置（约束规范 §8.2 页面访问权限、§12 菜单权限和路由守卫）
 *
 * 单一数据源：菜单项、路由、权限点在此一处声明，避免「菜单隐藏了但路由可直达」这类不一致。
 * 新增页面只需在 ROUTES 追加一条，菜单与守卫自动生效。
 */
import React from 'react';
import type { RoleCode } from './types/api';
import {
  DashboardOutlined,
  BookOutlined,
  RobotOutlined,
  DatabaseOutlined,
  FolderOpenOutlined,
  SendOutlined,
  CheckSquareOutlined,
  SettingOutlined,
  FileSearchOutlined,
  TeamOutlined,
  TrophyOutlined,
  AlertOutlined,
  BarChartOutlined,
  UserAddOutlined
} from '@ant-design/icons';

import Hall from './pages/Hall';
import ExamDetail from './pages/ExamDetail';
import Answer from './pages/Answer';
import Result from './pages/Result';
import WrongBook from './pages/WrongBook';
import Workbench from './pages/Workbench';
import AiBank from './pages/AiBank';
import DocLib from './pages/DocLib';
import Publish from './pages/Publish';
import Grading from './pages/Grading';
import Scores from './pages/Scores';
import Stats from './pages/Stats';
import Manage from './pages/Manage';
import Audit from './pages/Audit';
import AccountsImport from './pages/AccountsImport';
/* 移动端页面变体（方案 D）：同一 URL、同一路由，按设备能力渲染不同组件树。
   未提供 mobile 的页面在移动端走 DesktopOnly 兜底，不做「缩小版桌面页」。 */
import MobileHall from './pages/mobile/MobileHall';
import MobileExamDetail from './pages/mobile/MobileExamDetail';
import MobileAnswer from './pages/mobile/MobileAnswer';
import MobileResult from './pages/mobile/MobileResult';
import MobileWrongBook from './pages/mobile/MobileWrongBook';
/* 成绩中心移动端变体：教师手机上直接查看考生成绩与逐题明细，不再走「电脑端」兜底 */
import MobileScores from './pages/mobile/MobileScores';
/* 管理类移动变体（第一批）：考试管理、阅卷中心、分析看板 */
import MobileManage from './pages/mobile/MobileManage';
import MobileGrading from './pages/mobile/MobileGrading';
import MobileStats from './pages/mobile/MobileStats';
/* 命题与发布移动变体（第二批）：AI 题库、考试发布 */
import MobileAiBank from './pages/mobile/MobileAiBank';
import MobilePublish from './pages/mobile/MobilePublish';
/* 命题工具移动变体（第三批）：AI 命题工作台、文档库（选题组卷 + 试卷练习库） */
import MobileWorkbench from './pages/mobile/MobileWorkbench';
import MobileDocLib from './pages/mobile/MobileDocLib';
/* 账户导入移动端变体（第四批）：手机可独立完成选文件/粘贴 → 预检 → 导入 → 重试 */
import MobileAccountsImport from './pages/mobile/MobileAccountsImport';
/* 管理员端创建学员 / 教师账号（姓名 → 账号 → 所在班级；教师可挂多个班级） */
import MobileAccountCreate from './pages/mobile/MobileAccountCreate';
/* V2 三端核心移动端页面：刷题、排行榜与解析报告、AI异常分析与埋点、教师学情与通知 */
import MobilePractice from './pages/mobile/MobilePractice';
import MobileLeaderboard from './pages/mobile/MobileLeaderboard';
import MobileAnomalies from './pages/mobile/MobileAnomalies';
import MobileTeacherOverview from './pages/mobile/MobileTeacherOverview';
import MobileTeacherNotices from './pages/mobile/MobileTeacherNotices';
import MobileTeacherMembers from './pages/mobile/MobileTeacherMembers';
import MobileTeacherMemberDetail from './pages/mobile/MobileTeacherMemberDetail';
import MobileTeacherAi from './pages/mobile/MobileTeacherAi';
import MobileWrongPractice from './pages/mobile/MobileWrongPractice';
import MobileReports from './pages/mobile/MobileReports';

/** 侧栏分组：把 10 个一级入口按使用场景收敛成三组，减少横向扫描成本 */
export type MenuGroup = 'learn' | 'compose' | 'manage';

export const MENU_GROUPS: { key: MenuGroup; title: string }[] = [
  { key: 'learn', title: '学习与考试' },
  { key: 'compose', title: '命题工具' },
  { key: 'manage', title: '教学管理' }
];

export interface AppRouteConfig {
  /** 路由路径，支持 :param */
  path: string;
  /** 页面组件（桌面端） */
  element: React.ReactNode;
  /** 移动端变体；缺省时移动端渲染 DesktopOnly 兜底页 */
  mobile?: React.ReactNode;
  /** §8.2 页面访问所需权限点，缺省表示登录即可访问 */
  perm?: string;
  /** 角色白名单：缺省表示所有角色可见；配置后仅列出的角色可见/可访问（教师端收敛用） */
  roles?: RoleCode[];
  /** 侧栏菜单信息，缺省表示不在菜单中展示（详情类页面） */
  menu?: { label: string; icon: React.ReactNode; group: MenuGroup };
  /** 详情页归属的一级菜单，用于侧栏高亮（如成绩单高亮「考试大厅」） */
  parent?: string;
}

export const ROUTES: AppRouteConfig[] = [
  /* 考试大厅与错题本仅面向学员端（管理员端核心是发布/学习方案/AI出题组卷/异常分析） */
  {
    path: '/hall',
    element: <Hall />,
    mobile: <MobileHall />,
    perm: 'exam:read',
    roles: ['student'],
    menu: { label: '题库与考试', icon: <DashboardOutlined />, group: 'learn' }
  },
  {
    path: '/wrong',
    element: <WrongBook />,
    mobile: <MobileWrongBook />,
    perm: 'wrongbook:manage',
    roles: ['student'],
    menu: { label: '错题本', icon: <BookOutlined />, group: 'learn' }
  },
  {
    path: '/wrong/practice',
    element: <MobileWrongPractice />,
    mobile: <MobileWrongPractice />,
    perm: 'wrongbook:manage',
    roles: ['student'],
    parent: '/wrong'
  },
  {
    path: '/practice/:bankId',
    element: <MobilePractice />,
    mobile: <MobilePractice />,
    perm: 'exam:read',
    roles: ['student'],
    parent: '/hall'
  },
  {
    path: '/leaderboard',
    element: <MobileLeaderboard />,
    mobile: <MobileLeaderboard />,
    roles: ['student', 'teacher'],
    menu: { label: '排行榜', icon: <TrophyOutlined />, group: 'learn' }
  },
  {
    path: '/reports',
    element: <MobileReports />,
    mobile: <MobileReports />,
    roles: ['student'],
    parent: '/me'
  },
  {
    path: '/teacher-overview',
    element: <MobileTeacherOverview />,
    mobile: <MobileTeacherOverview />,
    perm: 'stats:read',
    roles: ['teacher'],
    menu: { label: '全班学情', icon: <BarChartOutlined />, group: 'manage' }
  },
  {
    path: '/teacher-notices',
    element: <MobileTeacherNotices />,
    mobile: <MobileTeacherNotices />,
    perm: 'stats:read',
    roles: ['teacher'],
    parent: '/me'
  },
  {
    path: '/teacher-members',
    element: <MobileTeacherMembers />,
    mobile: <MobileTeacherMembers />,
    perm: 'stats:read',
    roles: ['teacher'],
    menu: { label: '班级成员', icon: <TeamOutlined />, group: 'manage' }
  },
  {
    path: '/teacher-members/:userId',
    element: <MobileTeacherMemberDetail />,
    mobile: <MobileTeacherMemberDetail />,
    perm: 'stats:read',
    roles: ['teacher'],
    parent: '/teacher-members'
  },
  {
    path: '/teacher-ai',
    element: <MobileTeacherAi />,
    mobile: <MobileTeacherAi />,
    perm: 'stats:read',
    roles: ['teacher'],
    menu: { label: 'AI 教学助手', icon: <RobotOutlined />, group: 'manage' }
  },
  {
    path: '/anomalies',
    element: <MobileAnomalies />,
    mobile: <MobileAnomalies />,
    perm: 'grading:manage',
    roles: ['admin'],
    menu: { label: 'AI 异常分析', icon: <AlertOutlined />, group: 'manage' }
  },
  { path: '/workbench', element: <Workbench />, mobile: <MobileWorkbench />, perm: 'question:create', roles: ['admin'], menu: { label: '发布题库与试卷', icon: <RobotOutlined />, group: 'compose' } },
  { path: '/ai-bank', element: <AiBank />, mobile: <MobileAiBank />, perm: 'question:read', roles: ['admin'], menu: { label: 'AI 题库', icon: <DatabaseOutlined />, group: 'compose' } },
  { path: '/doclib', element: <DocLib />, mobile: <MobileDocLib />, perm: 'doclib:read', roles: ['admin'], menu: { label: '文档库', icon: <FolderOpenOutlined />, group: 'compose' } },
  { path: '/publish', element: <Publish />, mobile: <MobilePublish />, perm: 'exam:manage', roles: ['admin'], menu: { label: '考试发布', icon: <SendOutlined />, group: 'manage' } },
  /* 阅卷中心只对管理员开放（grading:manage）：教师端不出菜单、路由守卫拦 403、后端接口同样校验 */
  { path: '/grading', element: <Grading />, mobile: <MobileGrading />, perm: 'grading:manage', menu: { label: '阅卷中心', icon: <CheckSquareOutlined />, group: 'manage' } },
  { path: '/manage', element: <Manage />, mobile: <MobileManage />, perm: 'exam:manage', menu: { label: '考试管理', icon: <SettingOutlined />, group: 'manage' } },
  /* 成绩中心：教师查看学生考试成绩、逐题得分与推送流水的唯一入口（管理+看板+成绩中心三件套之一） */
  { path: '/scores', element: <Scores />, mobile: <MobileScores />, perm: 'stats:read', menu: { label: '成绩中心', icon: <TrophyOutlined />, group: 'manage' } },
  { path: '/audit', element: <Audit />, perm: 'audit:read', menu: { label: '审计与事件', icon: <FileSearchOutlined />, group: 'manage' } },
  /* 账户导入：批量建号/改号，权限点与「查看账号」分开（user:manage ≠ user:read） */
  { path: '/accounts/import', element: <AccountsImport />, mobile: <MobileAccountsImport />, perm: 'user:manage', menu: { label: '账户导入', icon: <TeamOutlined />, group: 'manage' } },
  /* 创建学员 / 教师账号：管理员端不另设班级；学员默认与管理员同班，教师可挂多个班级 */
  { path: '/accounts/create', element: <MobileAccountCreate />, mobile: <MobileAccountCreate />, perm: 'user:manage', roles: ['admin'], menu: { label: '创建账号', icon: <UserAddOutlined />, group: 'manage' } },
  /* 详情类页面：不在菜单展示，直接访问仍需权限点（§16.1 改地址无法绕过） */
  { path: '/exam/:examId', element: <ExamDetail />, mobile: <MobileExamDetail />, perm: 'exam:read', parent: '/hall' },
  /* 答题页：移动端提供完整作答变体，接口、答案结构、判分与计时口径与 PC 完全一致。
     教师端不作答，只有学员与管理员（测试开考）可进。 */
  { path: '/answer/:attemptId', element: <Answer />, mobile: <MobileAnswer />, perm: 'exam:submit', roles: ['student', 'admin'], parent: '/hall' },
  { path: '/result/:attemptId', element: <Result />, mobile: <MobileResult />, perm: 'record:read', parent: '/hall' },
  { path: '/stats/:examId', element: <Stats />, mobile: <MobileStats />, perm: 'stats:read', parent: '/manage' }
];

/** 角色白名单判定：未配置 roles 表示所有角色可见；配置后当前角色必须在名单内 */
function roleVisible(roles: RoleCode[] | undefined, userRoles: RoleCode[]): boolean {
  if (!roles) return true;
  return roles.some((r) => userRoles.includes(r));
}

/** 菜单项（按权限点 + 角色白名单过滤） */
export function menuItems(hasPerm: (perm: string) => boolean, userRoles?: RoleCode[]) {
  return ROUTES.filter((r) =>
    r.menu && (!r.perm || hasPerm(r.perm)) && (!userRoles || roleVisible(r.roles, userRoles))
  ).map((r) => ({
    key: r.path,
    icon: r.menu!.icon,
    label: r.menu!.label,
    group: r.menu!.group
  }));
}

/** 页面可访问性：权限点 + 角色白名单都通过才放行（供路由守卫用） */
export function routeAllowedFor(route: AppRouteConfig | undefined, hasPerm: (perm: string) => boolean, userRoles: RoleCode[]): boolean {
  if (!route) return true;
  if (route.perm && !hasPerm(route.perm)) return false;
  if (!roleVisible(route.roles, userRoles)) return false;
  return true;
}

/** 取当前路径对应的路由配置，用于权限守卫 */
export function matchRoute(pathname: string): AppRouteConfig | undefined {
  return ROUTES.find((r) => {
    const pattern = new RegExp(`^${r.path.replace(/:[^/]+/g, '[^/]+')}$`);
    return pattern.test(pathname);
  });
}

/** 侧栏高亮项：详情页回溯到 parent，菜单页取自身（§16.4 导航与页面对应） */
export function activeMenuKey(pathname: string): string {
  const route = matchRoute(pathname);
  if (route?.menu) return route.path;
  if (route?.parent) return route.parent;
  return '/' + (pathname.split('/')[1] || 'hall');
}
