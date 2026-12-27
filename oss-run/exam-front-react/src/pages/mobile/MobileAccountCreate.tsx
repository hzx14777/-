/**
 * 管理员端：创建学员 / 教师账号
 *
 * 需求口径：
 * - 管理员创建账号时依次填写：姓名 → 账号 → 所在班级（初始密码选填，留空自动生成强密码）；
 * - 默认创建学员账号，班级目录仅保留唯一教学班「26网安二区」；
 * - 管理员端不另设班级：班级只从现有教学班目录中选择，不提供新建班级入口；
 * - 教师账号同样从该班级目录中选择任教班级（classIds 保留多班兼容结构）。
 */
import { useEffect, useMemo, useState } from 'react';
import { App as AntApp, Button, Input } from 'antd';
import {
  CheckCircleFilled,
  CheckOutlined,
  CopyOutlined,
  IdcardOutlined,
  SearchOutlined,
  TeamOutlined,
  UserAddOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { copyText } from '../../native/bridge';
import { useSession } from '../../contexts/session';
import { formatDateTime } from '../../utils/format';
import PageError from '../../components/PageError';
import PageLoading from '../../components/PageLoading';

const ACCOUNT_RE = /^[\u4e00-\u9fa5A-Za-z0-9][\u4e00-\u9fa5A-Za-z0-9._-]{1,31}$/;
/** 与后端 auth.js checkPassword / 离线引擎保持一致：长度、四类字符，且不能以简单词开头 */
const PWD_HINT = '至少 10 位，需同时包含大写字母、小写字母、数字和符号，且不能以 yj2026 / password / admin / 123456 等简单词开头';
const PWD_SIMPLE_RE = /^(?:yj@?2026|password|admin|123456)/i;

function pwdValid(v: string): boolean {
  return (
    v.length >= 10 &&
    v.length <= 128 &&
    /[a-z]/.test(v) &&
    /[A-Z]/.test(v) &&
    /[0-9]/.test(v) &&
    /[^A-Za-z0-9]/.test(v) &&
    !PWD_SIMPLE_RE.test(v)
  );
}

interface ClassOption {
  id: string;
  name: string;
  dept?: string;
  studentCount?: number;
  teacherCount?: number;
}

interface CreatedResult {
  user: {
    id: string;
    name: string;
    account: string;
    role: string;
    roleLabel: string;
    className: string;
    classNames: string[];
  };
  initialPassword: string;
  generatedPassword: boolean;
}

export default function MobileAccountCreate() {
  const { message } = AntApp.useApp();
  const { user } = useSession();
  const [options, setOptions] = useState<any>(null);
  const [accounts, setAccounts] = useState<any[]>([]);
  const [accountKeyword, setAccountKeyword] = useState('');
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const [role, setRole] = useState<'student' | 'teacher'>('student');
  const [name, setName] = useState('');
  const [account, setAccount] = useState('');
  const [classId, setClassId] = useState('');
  const [classIds, setClassIds] = useState<string[]>([]);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [created, setCreated] = useState<CreatedResult | null>(null);

  const classes: ClassOption[] = useMemo(() => options?.classes || [], [options]);
  const defaultClassId: string = options?.defaultClassId || '';
  const adminClassName = useMemo(
    () => classes.find((c) => c.id === defaultClassId)?.name || '',
    [classes, defaultClassId]
  );

  const loadAccounts = () =>
    endpoints
      .v2AdminAccounts()
      .then((r: any) => setAccounts(r?.items || []))
      .catch(() => {});

  /* 全量账号列表可能 50+ 条：按姓名 / 账号 / 角色关键字过滤，便于管理员快速定位刚开通的账号 */
  const accountKey = accountKeyword.trim().toLowerCase();
  const filteredAccounts = accountKey
    ? accounts.filter((a) =>
        [a.name, a.account, a.roleLabel].some((v) => String(v || '').toLowerCase().includes(accountKey))
      )
    : accounts;

  useEffect(() => {
    let alive = true;
    setLoadError(false);
    endpoints
      .v2AdminAccountOptions()
      .then((r: any) => {
        if (!alive) return;
        setOptions(r);
        /* 学员默认班级 = 管理员所在班级（管理员无班级时后端回退现有目录首个班级） */
        setClassId((prev) => prev || String(r?.defaultClassId || ''));
      })
      .catch(() => {
        if (alive) setLoadError(true);
      });
    loadAccounts();
    return () => {
      alive = false;
    };
  }, [reloadKey]);

  if (!options) {
    if (loadError) {
      return (
        <div className="m-card" style={{ padding: 14 }}>
          <PageError
            title="账号创建页加载失败"
            description="请检查网络连接后重试，已有账号数据不会丢失"
            onRetry={() => setReloadKey((k) => k + 1)}
            style={{ marginBottom: 0 }}
          />
        </div>
      );
    }
    return <PageLoading tip="正在加载班级与账号信息…" minHeight={280} />;
  }

  const toggleTeacherClass = (id: string) => {
    setError('');
    setClassIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const resetForm = (keepRole = true) => {
    setCreated(null);
    setName('');
    setAccount('');
    setPassword('');
    setError('');
    if (!keepRole) {
      setRole('student');
      setClassId(defaultClassId);
      setClassIds([]);
    }
  };

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (submitting) return;
    setError('');
    const n = name.trim();
    const a = account.trim();
    if (!n) {
      setError('请填写姓名');
      return;
    }
    if (n.length > 20) {
      setError('姓名不能超过 20 个字符');
      return;
    }
    if (!a) {
      setError('请填写账号');
      return;
    }
    if (!ACCOUNT_RE.test(a)) {
      setError('账号格式不正确：2–32 位，以字母、数字或汉字开头，可含字母、数字、汉字、点、下划线、短横线');
      return;
    }
    if (role === 'student' && !classId) {
      setError('请选择所在班级');
      return;
    }
    if (role === 'teacher' && classIds.length === 0) {
      setError('请至少选择一个任教班级');
      return;
    }
    const pwd = password.trim();
    if (pwd && !pwdValid(pwd)) {
      setError(`初始密码不符合要求：${PWD_HINT}`);
      return;
    }
    setSubmitting(true);
    try {
      const body: any = { name: n, account: a, role };
      if (role === 'student') body.classId = classId;
      else body.classIds = classIds;
      if (pwd) body.password = pwd;
      const r = await endpoints.v2CreateAdminAccount(body);
      setCreated(r);
      message.success(`已创建${r?.user?.roleLabel || (role === 'teacher' ? '教师' : '学员')}账号：${r?.user?.name || n}`);
      setName('');
      setAccount('');
      setPassword('');
      await loadAccounts();
    } catch (err: any) {
      setError(err?.message || '账号创建失败，请稍后重试');
    } finally {
      setSubmitting(false);
    }
  };

  const copyCreated = async () => {
    if (!created) return;
    const text = `姓名：${created.user.name}\n账号：${created.user.account}\n初始密码：${created.initialPassword}`;
    const ok = await copyText(text);
    if (ok) message.success('账号与初始密码已复制');
    else message.warning('当前环境不支持一键复制，请长按密码手动复制');
  };

  const isTeacher = role === 'teacher';

  return (
    <div className="acc-page">
      {/* 顶部说明 */}
      <section className="acc-intro">
        <span className="acc-intro-ic" aria-hidden="true">
          <UserAddOutlined />
        </span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2>创建学员 / 教师账号</h2>
          <p>填写姓名、账号与所在班级即可开通账号；当前仅开放「26网安二区」，学员与教师均归属该班级。</p>
        </div>
      </section>

      {/* 创建成功回执：初始密码只展示这一次 */}
      {created && (
        <section className="m-card acc-success" aria-live="polite">
          <div className="acc-success-head">
            <CheckCircleFilled />
            <b>{created.user.roleLabel}账号创建成功</b>
          </div>
          <div className="acc-success-grid">
            <div>
              <span>姓名</span>
              <b>{created.user.name}</b>
            </div>
            <div>
              <span>账号</span>
              <b>{created.user.account}</b>
            </div>
            <div>
              <span>身份</span>
              <b>{created.user.roleLabel}</b>
            </div>
            <div>
              <span>所在班级</span>
              <b>{(created.user.classNames || []).join('、') || '—'}</b>
            </div>
            <div className="full">
              <span>初始密码{created.generatedPassword ? '（系统自动生成）' : ''}</span>
              <b className="acc-pwd">{created.initialPassword}</b>
            </div>
          </div>
          <p className="acc-success-tip">初始密码仅在此处显示一次，请转告本人并提醒登录后及时修改；该账号可在手机 App 与网页端登录。</p>
          <div className="acc-success-actions">
            <Button shape="round" icon={<CopyOutlined />} onClick={copyCreated}>
              复制账号与密码
            </Button>
            <Button type="primary" shape="round" onClick={() => resetForm()}>
              继续创建
            </Button>
          </div>
        </section>
      )}

      {/* 创建表单：姓名 → 账号 → 所在班级 */}
      <form className="m-card acc-form" onSubmit={submit} noValidate>
        <div className="zm-seg acc-role-seg" role="tablist" aria-label="账号类型">
          <button
            type="button"
            role="tab"
            aria-selected={role === 'student'}
            className={role === 'student' ? 'on' : ''}
            onClick={() => {
              setRole('student');
              setError('');
              setCreated(null);
            }}
          >
            学员账号
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={role === 'teacher'}
            className={role === 'teacher' ? 'on' : ''}
            onClick={() => {
              setRole('teacher');
              setError('');
              setCreated(null);
            }}
          >
            教师账号
          </button>
        </div>

        <div className="m-pwd-field">
          <label htmlFor="acc-name">
            姓名 <i className="acc-req">*</i>
          </label>
          <Input
            id="acc-name"
            size="large"
            value={name}
            maxLength={20}
            autoComplete="off"
            placeholder={isTeacher ? '请输入教师姓名' : '请输入学员姓名'}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError('');
            }}
          />
        </div>

        <div className="m-pwd-field">
          <label htmlFor="acc-account">
            账号 <i className="acc-req">*</i>
          </label>
          <Input
            id="acc-account"
            size="large"
            value={account}
            maxLength={32}
            autoComplete="off"
            placeholder={isTeacher ? '如 T2002（2–32 位字母/数字/汉字）' : '如 2023021（2–32 位字母/数字/汉字）'}
            onChange={(e) => {
              setAccount(e.target.value);
              if (error) setError('');
            }}
          />
          <p className="acc-hint">用于登录，2–32 位，须以字母、数字或汉字开头，可含 . _ -</p>
        </div>

        <div className="m-pwd-field">
          <label>
            {isTeacher ? '任教班级' : '所在班级'} <i className="acc-req">*</i>
          </label>
          <div className="acc-class-list" role={isTeacher ? 'group' : 'radiogroup'} aria-label={isTeacher ? '选择任教班级（可多选）' : '选择所在班级'}>
            {classes.map((c) => {
              const active = isTeacher ? classIds.includes(c.id) : classId === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  role={isTeacher ? 'checkbox' : 'radio'}
                  aria-checked={active}
                  className={`acc-class-item${active ? ' on' : ''}`}
                  onClick={() => {
                    setError('');
                    if (isTeacher) toggleTeacherClass(c.id);
                    else setClassId(c.id);
                  }}
                >
                  <span className="acc-class-ic" aria-hidden="true">
                    {active ? <CheckOutlined /> : <TeamOutlined />}
                  </span>
                  <span className="acc-class-main">
                    <b>{c.name}</b>
                    <em>
                      {isTeacher ? `学员 ${c.studentCount ?? 0} 人 · 教师 ${c.teacherCount ?? 0} 人` : `现有学员 ${c.studentCount ?? 0} 人`}
                      {!isTeacher && c.id === defaultClassId ? ' · 默认班级' : ''}
                    </em>
                  </span>
                </button>
              );
            })}
          </div>
          <p className="acc-hint">
            {isTeacher
              ? '请选择任教班级（当前仅开放「26网安二区」）；教师端将可查看并管理所选班级的学员'
              : `学员统一分到「${adminClassName || '26网安二区'}」，管理员端不另设班级`}
          </p>
        </div>

        <div className="m-pwd-field">
          <label htmlFor="acc-pwd">初始密码（选填）</label>
          <Input.Password
            id="acc-pwd"
            size="large"
            value={password}
            autoComplete="new-password"
            placeholder="留空将自动生成 14 位强密码"
            onChange={(e) => {
              setPassword(e.target.value);
              if (error) setError('');
            }}
          />
          <p className="acc-hint">{PWD_HINT}</p>
        </div>

        {error && (
          <p className="m-pwd-err acc-err" role="alert">
            {error}
          </p>
        )}

        <Button
          type="primary"
          htmlType="submit"
          block
          shape="round"
          size="large"
          icon={<UserAddOutlined />}
          loading={submitting}
          disabled={submitting}
          className="acc-submit"
        >
          {submitting ? '正在创建…' : `创建${isTeacher ? '教师' : '学员'}账号`}
        </Button>
      </form>

      {/* 已创建的学员 / 教师账号：全量展示（可搜索、列表内滚动），便于管理员核对批量导入结果 */}
      <section className="m-card acc-recent">
        <div className="acc-recent-head">
          <div className="m-card-title" style={{ marginBottom: 0 }}>
            <IdcardOutlined style={{ marginRight: 6 }} />
            已创建的账号
          </div>
          <span className="acc-recent-count">{accounts.length} 个</span>
        </div>
        {accounts.length === 0 ? (
          <div className="acc-empty">还没有学员或教师账号，创建后会显示在这里</div>
        ) : (
          <>
            <Input
              allowClear
              value={accountKeyword}
              onChange={(e) => setAccountKeyword(e.target.value)}
              placeholder="按姓名、账号或角色搜索"
              prefix={<SearchOutlined style={{ color: '#9aa7bb' }} />}
              className="acc-search"
              style={{ marginBottom: 8 }}
            />
            <div className="acc-recent-list">
              {filteredAccounts.length === 0 ? (
                <div className="acc-empty">没有匹配「{accountKeyword.trim()}」的账号</div>
              ) : (
                filteredAccounts.map((a, idx) => (
                  <div key={a.id} className="acc-row" style={{ borderTop: idx === 0 ? 'none' : '1px dashed #eef2f8' }}>
                    <span className={`acc-avatar${a.role === 'teacher' ? ' tch' : ''}`} aria-hidden="true">
                      {String(a.name || '?').slice(0, 1)}
                    </span>
                    <div className="acc-row-main">
                      <div className="acc-row-top">
                        <b>{a.name}</b>
                        <span className={`kb-tag ${a.role === 'teacher' ? 'mint' : 'blue'}`}>{a.roleLabel}</span>
                      </div>
                      <div className="acc-row-sub">
                        账号 {a.account} · {(a.classNames || []).join('、') || '未分配班级'}
                      </div>
                    </div>
                    <span className="acc-row-time">{a.createdAt ? formatDateTime(a.createdAt) : ''}</span>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </section>

      <p className="acc-foot">
        当前管理员：{user?.realName || '管理员'}
        {adminClassName ? ` · 学员默认班级：${adminClassName}` : ''}
      </p>
    </div>
  );
}
