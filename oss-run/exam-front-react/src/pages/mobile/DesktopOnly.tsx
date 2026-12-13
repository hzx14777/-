/**
 * 移动端未适配页兜底
 *
 * 方案 D 的取舍：移动端只开放高频场景，未适配的管理/创作类页面明确提示「请在电脑端完成」，
 * 而不是渲染一个挤压变形的桌面页（半成品比明确的边界更伤体验）。
 */
import { Button } from 'antd';
import { DesktopOutlined, LeftOutlined } from '@ant-design/icons';
import { useLocation, useNavigate } from 'react-router-dom';
import { useDevice } from '../../device';
import { useSession } from '../../contexts/session';
import { matchRoute } from '../../routes';

/** 移动端已开放的页面，用于给用户明确的去处 */
const AVAILABLE_STUDENT = ['考试大厅', '考试详情', '成绩单', '错题本'];
/** 教师端：考试管理、阅卷中心、成绩中心、分析看板均已有移动端专属页 */
const AVAILABLE_TEACHER = ['考试管理', '阅卷中心', '成绩中心', '分析看板'];
/** 管理员：命题工具、考试管理、账户导入已适配，仅剩审计与事件（多栏核对日志） */
const AVAILABLE_ADMIN = [
  '考试大厅', 'AI 命题工作台', 'AI 题库', '文档库', '考试发布', '阅卷中心', '考试管理', '成绩中心', '分析看板', '账户导入'
];

export default function DesktopOnly() {
  const nav = useNavigate();
  const loc = useLocation();
  const { setPref } = useDevice();
  const { user } = useSession();
  const roles = user?.roles || [];
  const isTeacher = roles.includes('teacher') && !roles.includes('admin');
  const isAdmin = roles.includes('admin');
  const avails = isAdmin ? AVAILABLE_ADMIN : isTeacher ? AVAILABLE_TEACHER : AVAILABLE_STUDENT;
  const title = matchRoute(loc.pathname)?.menu?.label || '该功能';

  return (
    <div className="m-unsupported">
      <span className="ico">
        <DesktopOutlined />
      </span>
      <h2>{title}需在电脑端使用</h2>
      <p>
        {isAdmin
          ? '审计与事件仍为多栏核对表格，窄屏下无法保证准确率，请在电脑版完成。AI 命题工作台、AI 题库、文档库、考试发布、阅卷中心、考试管理、成绩中心、分析看板与账户导入已提供手机版，可从抽屉直接进入。'
          : isTeacher
            ? '该功能包含多栏表格、组卷编辑或长流程表单，窄屏下无法保证操作准确率，请切换到电脑版再操作。考试管理、阅卷中心、成绩中心与分析看板已提供手机版，可从抽屉直接进入。'
            : '该页面包含批量表格、组卷编辑或多栏校对，窄屏下无法保证操作准确率，因此移动端暂不开放。你可以回到考试大厅继续查看考试与成绩。'}
      </p>

      <div className="acts">
        {!isTeacher && (
          <Button type="primary" icon={<LeftOutlined />} onClick={() => nav('/hall')}>
            返回考试大厅
          </Button>
        )}
        <Button type={isTeacher ? 'primary' : 'default'} onClick={() => setPref('desktop')}>切换到电脑版</Button>
      </div>

      <div className="avail">
        <b style={{ color: '#415066' }}>移动端当前可用</b>
        <div>{avails.join(' · ')}</div>
        <div style={{ marginTop: 4, color: '#8A97A8' }}>
          正式考试作答请使用机房电脑：移动端无法强制全屏与完整记录切屏行为，平台按合规要求不开放手机作答。
        </div>
      </div>
    </div>
  );
}
