/**
 * 账户批量导入（管理员）
 *
 * 场景：开学/联调时一次性把几十上百个账号灌进平台，PC 与 App（APK）共用同一页面。
 * 流程：选文件或粘贴 → 服务端预检（dryRun，不落库）→ 逐行结论 → 确认导入 → 汇总 + 失败重试。
 *
 * 几个刻意的取舍：
 * 1) 解析与校验全部在服务端（accounts-import.js），前端不复刻规则，避免「前端放过了、后端拒了」；
 * 2) 失败行不要求用户手改文件：原样重投即可，已成功的行会按「账号已存在」跳过，结果幂等；
 * 3) 弱口令默认关闭。预检发现全是口令不合规时给出「允许弱口令并重新校验」，而不是一开始就放开。
 */
import { useMemo, useState } from 'react';
import { Alert, Button, Checkbox, Input, Radio, Space, Tag, Tooltip, Typography, Upload, App as AntApp } from 'antd';
import {
  CloudUploadOutlined,
  DownloadOutlined,
  ReloadOutlined,
  SafetyOutlined,
  ThunderboltOutlined
} from '@ant-design/icons';
import { endpoints } from '../api';
import { saveTextFile } from '../native/bridge';
import { readFileText } from '../utils/fileText';
import { dict } from '../constants/dictionary';
import { PageContainer, DataTable, StatCard } from '../components';

type Action = 'create' | 'update' | 'skip' | 'fail' | 'created' | 'updated' | 'skipped' | 'failed';

interface ImportItem {
  line: number;
  account: string;
  name: string;
  role: string;
  action: Action;
  code: string;
  reason: string;
  detail?: string;
  userId?: string;
}

interface ImportSummary {
  total: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  ok: number;
  reasons: { code: string; label: string; count: number; action: string }[];
}

interface ImportPlan {
  dryRun: boolean;
  mode: 'skip' | 'update';
  summary: ImportSummary;
  items: ImportItem[];
}

/** 行状态 → 标签文案与颜色（预检与正式导入共用一套，文案区分「将…」与已发生） */
const STATUS_META: Record<Action, { label: string; color: string }> = {
  create: { label: '可创建', color: 'blue' },
  update: { label: '将更新', color: 'geekblue' },
  skip: { label: '将跳过', color: 'default' },
  fail: { label: '不可导入', color: 'red' },
  created: { label: '已创建', color: 'green' },
  updated: { label: '已更新', color: 'geekblue' },
  skipped: { label: '已跳过', color: 'default' },
  failed: { label: '失败', color: 'red' }
};

const isOk = (a: Action) => a === 'create' || a === 'created' || a === 'update' || a === 'updated';
const isFail = (a: Action) => a === 'fail' || a === 'failed';
const isSkip = (a: Action) => a === 'skip' || a === 'skipped';

const roleLabel = (r: string) => (r ? dict('role', r).label || r : '-');

/** 生成 CSV 报告：带 BOM，Excel 直接打开不乱码 */
function toCsv(items: ImportItem[]) {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['行号', '账号', '姓名', '角色', '结果', '原因', '明细'];
  const body = items.map((i) => [
    i.line, i.account, i.name, roleLabel(i.role), STATUS_META[i.action]?.label || i.action, i.reason || '', i.detail || ''
  ]);
  return '\uFEFF' + [head, ...body].map((r) => r.map(esc).join(',')).join('\r\n');
}

/** 下载：Web 走浏览器下载，App 壳（Android / iOS / 鸿蒙）走原生保存到系统下载目录或分享面板 */
function download(name: string, content: string, type = 'text/csv;charset=utf-8') {
  return saveTextFile(name, content, type);
}

export default function AccountsImport() {
  const { message: msg } = AntApp.useApp();
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [mode, setMode] = useState<'skip' | 'update'>('skip');
  const [allowWeak, setAllowWeak] = useState(false);
  const [defaultPwd, setDefaultPwd] = useState('');
  const [preview, setPreview] = useState<ImportPlan | null>(null);
  const [result, setResult] = useState<ImportPlan | null>(null);
  const [busy, setBusy] = useState<'' | 'check' | 'import' | 'retry'>('');
  const [filter, setFilter] = useState<'all' | 'ok' | 'fail' | 'skip'>('all');

  const plan = result || preview;
  const summary = plan?.summary;

  /** weakOverride：点「允许弱口令并重新校验」时与 setAllowWeak 在同一次事件里，
      读 state 会拿到旧值（React 批处理），必须显式传入 */
  const run = async (dryRun: boolean, tag: 'check' | 'import' | 'retry', weakOverride?: boolean) => {
    if (!text.trim()) {
      msg.warning('请先选择文件或粘贴账号数据');
      return;
    }
    setBusy(tag);
    try {
      const data = await endpoints.accountsImport({
        csv: text,
        mode,
        dryRun,
        allowWeakPassword: weakOverride ?? allowWeak,
        defaultPassword: defaultPwd.trim()
      });
      if (dryRun) {
        setPreview(data);
        setResult(null);
      } else {
        setResult(data);
        const s = data.summary;
        if (tag === 'retry') {
          msg.success(`重试完成：本次成功 ${s.ok} 行，仍失败 ${s.failed} 行`);
        } else if (s.failed === 0) {
          msg.success(`导入完成：成功 ${s.ok} 行${s.skipped ? `，跳过 ${s.skipped} 行` : ''}`);
        } else {
          msg.warning(`导入完成：成功 ${s.ok} 行，失败 ${s.failed} 行`);
        }
      }
    } catch {
      /* 统一请求层已提示错误（含 requestId），这里只负责收尾状态 */
    } finally {
      setBusy('');
    }
  };

  const pickFile = async (file: File) => {
    const raw = await readFileText(file);
    if (!raw.trim()) {
      msg.error('文件内容为空');
      return;
    }
    setText(raw);
    setFileName(file.name);
    setPreview(null);
    setResult(null);
  };

  const loadTemplate = async () => {
    try {
      const r = await endpoints.accountsImportTemplate();
      const ok = await download('账户导入模板.csv', '\uFEFF' + r.template);
      if (!ok) msg.warning('当前环境无法直接保存文件');
    } catch {
      /* 已由请求层提示 */
    }
  };

  const rows = useMemo(() => {
    const list = plan?.items || [];
    return list
      .filter((i) => (filter === 'all' ? true : filter === 'ok' ? isOk(i.action) : filter === 'fail' ? isFail(i.action) : isSkip(i.action)))
      .map((i) => ({ ...i, id: `${i.line}-${i.account}` }));
  }, [plan, filter]);

  const weakOnly = !!preview
    && preview.summary.failed > 0
    && preview.summary.failed === (preview.summary.reasons.find((r) => r.code === 'PASSWORD_WEAK')?.count || 0);

  const columns = [
    { title: '行号', dataIndex: 'line', width: 64, render: (v: number) => <span className="num">{v}</span> },
    { title: '账号', dataIndex: 'account', width: 150, ellipsis: true },
    { title: '姓名', dataIndex: 'name', width: 120, ellipsis: true },
    { title: '角色', dataIndex: 'role', width: 96, render: (v: string) => roleLabel(v) },
    {
      title: '结果',
      dataIndex: 'action',
      width: 100,
      render: (v: Action) => <Tag color={STATUS_META[v]?.color}>{STATUS_META[v]?.label || v}</Tag>
    },
    {
      title: '原因 / 说明',
      dataIndex: 'reason',
      render: (_: string, r: ImportItem) => (
        <span style={{ color: isFail(r.action) ? '#c0392b' : 'var(--yj-text-2)' }}>
          {r.reason || '—'}
          {r.detail ? <span className="yj-hint">（{r.detail}）</span> : null}
        </span>
      )
    }
  ];

  return (
    <PageContainer
      title="账户导入"
      description="把账号清单批量导入平台：支持 CSV / JSON / 直接粘贴。先预检再入库，重复账号与格式问题逐行给出原因。"
      extra={
        <Space wrap>
          <Button icon={<DownloadOutlined />} onClick={loadTemplate}>下载模板</Button>
          {plan && (
            <Button icon={<DownloadOutlined />} onClick={async () => {
              const ok = await download(`账户导入报告-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(plan.items));
              if (!ok) msg.warning('当前环境无法直接保存文件');
            }}>
              导出报告
            </Button>
          )}
        </Space>
      }
    >
      <div className="yj-kpi-row">
        <StatCard label="总行数" value={summary ? summary.total : '—'} suffix="行" note="本次上传的有效数据行" icon={<SafetyOutlined />} />
        <StatCard
          label={result ? '成功' : '可创建'}
          value={summary ? summary.ok : '—'}
          suffix="行"
          color="#0F9D76"
          note={result ? '已写入账号库，可直接登录' : '预检通过，确认后才会写入'}
          icon={<ThunderboltOutlined />}
        />
        <StatCard label="跳过" value={summary ? summary.skipped : '—'} suffix="行" color="#6B7A90" note="账号已存在，未做改动" />
        <StatCard label="失败" value={summary ? summary.failed : '—'} suffix="行" color="#c0392b" note="格式/口令/占用冲突，见下方原因" />
      </div>

      {weakOnly && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message="失败行全部是口令不合规"
          description="导入的口令需要满足「≥10 位 + 大小写 + 数字 + 符号」。测试账号可临时放开策略。"
          action={
            <Button size="small" onClick={() => { setAllowWeak(true); run(true, 'check', true); }}>
              允许弱口令并重新校验
            </Button>
          }
        />
      )}

      <div className="yj-import-grid">
        <div className="yj-panel yj-panel-pad">
          <div className="yj-panel-head" style={{ padding: '0 0 10px', borderBottom: 'none' }}>
            <b>1. 选择数据</b>
            <span className="yj-sub">CSV 首行需为表头</span>
          </div>
          <Upload.Dragger
            accept=".csv,.txt,.json"
            maxCount={1}
            showUploadList={false}
            beforeUpload={(file) => { pickFile(file as File); return false; }}
            style={{ marginBottom: 10 }}
          >
            <p className="ant-upload-drag-icon" style={{ marginBottom: 6 }}><CloudUploadOutlined /></p>
            <p className="ant-upload-text" style={{ fontSize: 13 }}>点击或拖拽文件到此处</p>
            <p className="ant-upload-hint" style={{ fontSize: 11.5 }}>
              支持 .csv / .json；列名可用中文（账号、姓名、角色、密码…）
            </p>
          </Upload.Dragger>
          {fileName && <div className="yj-hint" style={{ marginBottom: 8 }}>已选择：{fileName}</div>}
          <Input.TextArea
            value={text}
            onChange={(e) => { setText(e.target.value); setPreview(null); setResult(null); setFileName(''); }}
            placeholder={'也可以直接粘贴，例如：\n账号,姓名,角色,密码\nstu1001,张三,学生,Abc@123456'}
            autoSize={{ minRows: 5, maxRows: 10 }}
            style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 12 }}
          />
        </div>

        <div className="yj-panel yj-panel-pad">
          <div className="yj-panel-head" style={{ padding: '0 0 10px', borderBottom: 'none' }}>
            <b>2. 导入选项</b>
          </div>
          <div className="yj-subhead">账号已存在时</div>
          <Radio.Group value={mode} onChange={(e) => { setMode(e.target.value); setPreview(null); setResult(null); }} style={{ marginBottom: 12 }}>
            <Space direction="vertical" size={4}>
              <Radio value="skip">跳过，保留原账号（推荐）</Radio>
              <Radio value="update">覆盖更新资料并重置口令</Radio>
            </Space>
          </Radio.Group>

          <div className="yj-subhead">默认口令（行内没写密码时使用）</div>
          <Input.Password
            value={defaultPwd}
            onChange={(e) => setDefaultPwd(e.target.value)}
            placeholder="留空表示每行必须自带密码"
            style={{ marginBottom: 12 }}
          />

          <Checkbox checked={allowWeak} onChange={(e) => { setAllowWeak(e.target.checked); setPreview(null); setResult(null); }}>
            <Tooltip title="跳过「≥10 位 + 大小写 + 数字 + 符号」策略，仅用于演示/测试账号">
              允许弱口令（测试用）
            </Tooltip>
          </Checkbox>

          <div className="yj-toolbar" style={{ marginTop: 14, marginBottom: 0 }}>
            <Button onClick={() => run(true, 'check')} loading={busy === 'check'} disabled={!text.trim()}>预检</Button>
            <Button
              type="primary"
              onClick={() => run(false, 'import')}
              loading={busy === 'import'}
              disabled={!preview || preview.summary.ok === 0}
            >
              确认导入{preview?.summary.ok ? `（${preview.summary.ok} 行）` : ''}
            </Button>
            {result && result.summary.failed > 0 && (
              <Button icon={<ReloadOutlined />} onClick={() => run(false, 'retry')} loading={busy === 'retry'}>
                重试失败行
              </Button>
            )}
          </div>
          <div className="yj-hint" style={{ marginTop: 8 }}>
            导入会真实写库（口令按 scrypt 加盐哈希存储），并记一条「账户批量导入」审计。
          </div>
        </div>
      </div>

      {summary && summary.reasons.length > 0 && (
        <div className="yj-panel yj-panel-pad" style={{ marginTop: 12 }}>
          <div className="yj-panel-head" style={{ padding: '0 0 8px', borderBottom: 'none' }}>
            <b>{result ? '本次结果分布' : '预检结果分布'}</b>
            <span className="yj-sub">共 {summary.reasons.reduce((n, r) => n + r.count, 0)} 行需要关注</span>
          </div>
          <Space wrap size={[8, 8]}>
            {summary.reasons.map((r) => (
              <Tag key={r.code} color={r.action === 'fail' || r.action === 'failed' ? 'red' : 'default'}>
                {r.label} × {r.count}
              </Tag>
            ))}
          </Space>
        </div>
      )}

      {plan && (
        <div className="yj-panel" style={{ marginTop: 12 }}>
          <div className="yj-toolbar" style={{ padding: '10px 13px', marginBottom: 0, borderBottom: '1px solid var(--yj-line)' }}>
            <Typography.Text strong>{result ? '导入明细' : '预检明细'}</Typography.Text>
            <span className="sp" />
            <Radio.Group size="small" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <Radio.Button value="all">全部 {plan.summary.total}</Radio.Button>
              <Radio.Button value="ok">成功 {plan.summary.ok}</Radio.Button>
              <Radio.Button value="skip">跳过 {plan.summary.skipped}</Radio.Button>
              <Radio.Button value="fail">失败 {plan.summary.failed}</Radio.Button>
            </Radio.Group>
          </div>
          <DataTable<ImportItem & { id: string }>
            rowKey="id"
            columns={columns}
            dataSource={rows}
            emptyText="没有符合条件的行"
            scroll={{ x: 680 }}
          />
        </div>
      )}
    </PageContainer>
  );
}
