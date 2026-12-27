/**
 * 移动端账户导入（管理员）
 *
 * 与 PC 版（pages/AccountsImport.tsx）同一套接口、同一套服务端规则，功能一一对应：
 *   模板      GET  /api/v1/accounts/import            → 模板 CSV + 单次行数上限
 *   预检/导入 POST /api/v1/accounts/import            → dryRun=1 只校验不落库；否则真实写库
 *
 * 差异只在「窄屏怎么拿数据、怎么看结论」：
 *   1) 选文件用原生 file picker（点按钮唤起系统文件选择），拿不到文件时退回粘贴 ——
 *      站点是 http，浏览器剪贴板读取接口不可用，所以不做「一键粘贴」；
 *   2) 逐行结论从表格改卡片：行号 + 账号 + 姓名·角色 + 结果徽章 + 原因，失败行红字；
 *   3) 明细超 50 行按「加载更多」分批渲染，2000 行也不卡；
 *   4) 确认导入前多一道确认弹窗（手机上误触代价太大，PC 无此步）。
 *
 * 刻意与 PC 保持一致：重复策略默认「跳过」、默认口令留空、弱口令默认关闭、
 * 失败行不要求手改文件（原样重投，已成功的行按「账号已存在」跳过，结果幂等）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { App as AntApp } from 'antd';
import {
  CloudUploadOutlined,
  DownloadOutlined,
  FileTextOutlined,
  ReloadOutlined
} from '@ant-design/icons';
import { endpoints } from '../../api';
import { dict } from '../../constants/dictionary';
import { saveTextFile } from '../../native/bridge';
import { readFileText } from '../../utils/fileText';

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

/** 行状态 → 文案与徽章语气（与 PC 的 STATUS_META 同一套文案，语气映射到 m-badge） */
const STATUS_META: Record<Action, { label: string; tone: string }> = {
  create: { label: '可创建', tone: 'pri' },
  update: { label: '将更新', tone: 'pri' },
  skip: { label: '将跳过', tone: '' },
  fail: { label: '不可导入', tone: 'bad' },
  created: { label: '已创建', tone: 'ok' },
  updated: { label: '已更新', tone: 'pri' },
  skipped: { label: '已跳过', tone: '' },
  failed: { label: '失败', tone: 'bad' }
};

const isOk = (a: Action) => a === 'create' || a === 'created' || a === 'update' || a === 'updated';
const isFail = (a: Action) => a === 'fail' || a === 'failed';
const isSkip = (a: Action) => a === 'skip' || a === 'skipped';

const roleLabel = (r: string) => (r ? dict('role', r).label || r : '—');

/** 与 PC 同一份 CSV 报告：带 BOM，Excel 直接打开不乱码 */
function toCsv(items: ImportItem[]) {
  const esc = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['行号', '账号', '姓名', '角色', '结果', '原因', '明细'];
  const body = items.map((i) => [
    i.line, i.account, i.name, roleLabel(i.role), STATUS_META[i.action]?.label || i.action,
    i.reason || '', i.detail || ''
  ]);
  return '\uFEFF' + [head, ...body].map((r) => r.map(esc).join(',')).join('\r\n');
}

/** 下载：Web 走浏览器下载，App 壳（Android / iOS / 鸿蒙）走原生保存到系统下载目录或分享面板 */
function download(name: string, content: string, type = 'text/csv;charset=utf-8') {
  return saveTextFile(name, content, type);
}

const PAGE = 50;

export default function MobileAccountsImport() {
  const { message: msg, modal } = AntApp.useApp();

  const [text, setText] = useState('');
  const [fileName, setFileName] = useState('');
  const [mode, setMode] = useState<'skip' | 'update'>('skip');
  const [allowWeak, setAllowWeak] = useState(false);
  const [defaultPwd, setDefaultPwd] = useState('');
  const [pwdShown, setPwdShown] = useState(false);
  const [preview, setPreview] = useState<ImportPlan | null>(null);
  const [result, setResult] = useState<ImportPlan | null>(null);
  const [busy, setBusy] = useState<'' | 'check' | 'import' | 'retry'>('');
  const [filter, setFilter] = useState<'all' | 'ok' | 'fail' | 'skip'>('all');
  const [shown, setShown] = useState(PAGE);
  const [maxRows, setMaxRows] = useState(0);
  const [tpl, setTpl] = useState('');

  const fileRef = useRef<HTMLInputElement | null>(null);
  const dataRef = useRef<HTMLDivElement | null>(null);
  const optRef = useRef<HTMLDivElement | null>(null);
  const checkRef = useRef<HTMLDivElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);

  const plan = result || preview;

  /* 行数上限与模板取一次（上限不在前端写死，跟随后端 MAX_ROWS） */
  useEffect(() => {
    let alive = true;
    endpoints
      .accountsImportTemplate()
      .then((r: any) => {
        if (!alive) return;
        setMaxRows(Number(r?.maxRows) || 0);
        setTpl(String(r?.template || ''));
      })
      .catch(() => {
        /* 拿不到不影响导入，只在「下载模板」时再报错 */
      });
    return () => {
      alive = false;
    };
  }, []);

  /** 结果块在选数据/选项两张卡之下，屏外；预检或导入完成后自动滚过去，省得用户找 */
  const focus = (ref: { current: HTMLDivElement | null }) => {
    setTimeout(() => ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 140);
  };

  const reset = () => {
    setPreview(null);
    setResult(null);
    setFilter('all');
    setShown(PAGE);
  };

  /** weakOverride：点「允许弱口令并重新校验」时同一次事件里改开关，
      直接用 state 会读到旧值（React 批处理），必须显式传入 */
  const run = async (dryRun: boolean, tag: 'check' | 'import' | 'retry', weakOverride?: boolean) => {
    if (!text.trim()) {
      msg.warning('请先选择文件或粘贴账号数据');
      return;
    }
    setBusy(tag);
    try {
      const data: any = await endpoints.accountsImport({
        csv: text,
        mode,
        dryRun,
        allowWeakPassword: weakOverride ?? allowWeak,
        defaultPassword: defaultPwd.trim()
      });
      if (dryRun) {
        setPreview(data);
        setResult(null);
        setFilter('all');
        setShown(PAGE);
        focus(checkRef);
        msg.success(`预检完成：可创建 ${data.summary.ok} 行，失败 ${data.summary.failed} 行`);
      } else {
        setResult(data);
        setShown(PAGE);
        focus(resultRef);
        const s = data.summary;
        if (tag === 'retry') msg.success(`重试完成：本次成功 ${s.ok} 行，仍失败 ${s.failed} 行`);
        else if (s.failed === 0) msg.success(`导入完成：成功 ${s.ok} 行${s.skipped ? `，跳过 ${s.skipped} 行` : ''}`);
        else msg.warning(`导入完成：成功 ${s.ok} 行，失败 ${s.failed} 行`);
      }
    } catch {
      /* 统一请求层已提示错误（含 requestId），这里只收尾状态 */
    } finally {
      setBusy('');
    }
  };

  const onFile = async (file?: File | null) => {
    if (!file) return;
    try {
      const raw = await readFileText(file);
      if (!raw.trim()) {
        msg.error('文件内容为空');
        return;
      }
      setText(raw);
      setFileName(file.name);
      reset();
    } catch {
      msg.error('读取文件失败，可改用粘贴方式');
    }
  };

  const loadTemplate = async () => {
    try {
      const body = tpl || String((await endpoints.accountsImportTemplate() as any)?.template || '');
      if (!tpl) setTpl(body);
      const ok = await download('账户导入模板.csv', '\uFEFF' + body);
      if (ok) msg.success('模板已保存，可直接用 Excel 打开填写');
      else msg.warning('当前环境无法直接保存文件');
    } catch {
      /* 已由请求层提示 */
    }
  };

  const askImport = () => {
    const ok = preview?.summary.ok || 0;
    modal.confirm({
      title: `确认导入 ${ok} 个账号`,
      content: '将真实写入账号库（口令按 scrypt 加盐哈希存储），并记一条「账户批量导入」审计。已存在的账号按所选策略处理。',
      okText: '确认导入',
      cancelText: '再想想',
      onOk: () => run(false, 'import')
    });
  };

  const weakOnly = !!preview
    && preview.summary.failed > 0
    && preview.summary.failed === (preview.summary.reasons.find((r) => r.code === 'PASSWORD_WEAK')?.count || 0);

  const rows = useMemo(
    () => (plan?.items || [])
      .filter((i) => (filter === 'all' ? true : filter === 'ok' ? isOk(i.action) : filter === 'fail' ? isFail(i.action) : isSkip(i.action)))
      .map((i) => ({ ...i, id: `${i.line}-${i.account}` })),
    [plan, filter]
  );

  /* 输入框里的有效行（估算，含表头），超过上限先提示，省得提交后被拒 */
  const lineCount = text.split(/\r?\n/).filter((l) => l.trim()).length - 1;

  const steps = [
    { label: '选数据', hint: '文件 / 粘贴', done: !!text.trim(), ref: dataRef },
    { label: '选项', hint: '重复策略', done: !!text.trim(), ref: optRef },
    { label: '预检', hint: '不写库', done: !!preview || !!result, ref: checkRef },
    { label: '导入', hint: '真实写库', done: !!result, ref: resultRef }
  ];
  const activeStep = steps.findIndex((s) => !s.done);

  const jump = (i: number) => steps[i]?.ref.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  return (
    <div className="m-im-page">
      <div className="m-sc-head">
        <div className="m-sc-title">
          <h2>账户导入</h2>
          <span>批量建号：先预检再入库，逐行给出原因</span>
        </div>
        <button type="button" className="m-sc-refresh" aria-label="下载模板" onClick={loadTemplate}>
          <DownloadOutlined />
        </button>
      </div>

      <div className="m-wb-steps m-im-steps">
        {steps.map((s, i) => (
          <button
            key={s.label}
            type="button"
            className={`m-wb-step${activeStep === i ? ' on' : ''}${s.done ? ' done' : ''}`}
            onClick={() => jump(i)}
          >
            <i>{i + 1}</i>
            <span>
              <b>{s.label}</b>
              <em>{s.hint}</em>
            </span>
          </button>
        ))}
      </div>

      {/* ---------------- 1. 选择数据 ---------------- */}
      <div className="m-card" ref={dataRef} id="m-im-data">
        <div className="m-card-title">
          1. 选择数据
          <span className="m-sub">CSV 首行需为表头</span>
        </div>

        <input
          ref={fileRef}
          type="file"
          accept=".csv,.txt,.json,text/csv,application/json,text/plain"
          className="m-im-filein"
          onChange={(e) => {
            onFile(e.target.files?.[0] || null);
            e.target.value = '';
          }}
        />
        <button type="button" className="m-im-file" onClick={() => fileRef.current?.click()}>
          <CloudUploadOutlined />
          <b>选择文件</b>
          <em>支持 .csv / .json / .txt（列名可用中文）</em>
        </button>

        {fileName && (
          <div className="m-im-picked">
            <FileTextOutlined />
            <span>{fileName}</span>
            <button
              type="button"
              aria-label="移除文件"
              onClick={() => {
                setFileName('');
                setText('');
                reset();
              }}
            >
              ×
            </button>
          </div>
        )}

        <div className="m-im-or">或直接粘贴</div>
        <textarea
          className="m-im-textarea"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setFileName('');
            reset();
          }}
          rows={6}
          placeholder={'账号,姓名,角色,密码\nstu1001,张三,学生,Abc@123456'}
          spellCheck={false}
        />

        <div className="m-im-meta">
          <span>
            {text.trim() ? `已识别约 ${Math.max(lineCount, 0)} 行（含表头）` : '尚未填入数据'}
            {maxRows ? ` · 单次上限 ${maxRows} 行` : ''}
          </span>
          {!!maxRows && lineCount > maxRows && <b>超出上限，请拆批导入</b>}
        </div>

        <div className="m-mg-acts">
          <button type="button" className="m-mg-act" onClick={loadTemplate}>
            <DownloadOutlined /> 下载模板
          </button>
          <button
            type="button"
            className="m-mg-act"
            disabled={!plan}
            onClick={async () => {
              if (!plan) return;
              const ok = await download(`账户导入报告-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(plan.items));
              if (!ok) msg.warning('当前环境无法直接保存文件');
            }}
          >
            <DownloadOutlined /> 导出报告
          </button>
        </div>
      </div>

      {/* ---------------- 2. 导入选项 ---------------- */}
      <div className="m-card" ref={optRef} id="m-im-opt">
        <div className="m-card-title">
          2. 导入选项
          <span className="m-sub">改动后需重新预检</span>
        </div>

        <div className="m-im-subhead">账号已存在时</div>
        <div className="m-im-modes">
          <button
            type="button"
            className={`m-im-mode${mode === 'skip' ? ' on' : ''}`}
            onClick={() => {
              setMode('skip');
              reset();
            }}
          >
            <b>跳过，保留原账号</b>
            <em>推荐。仅新建不存在的账号</em>
          </button>
          <button
            type="button"
            className={`m-im-mode${mode === 'update' ? ' on' : ''}`}
            onClick={() => {
              setMode('update');
              reset();
            }}
          >
            <b>覆盖更新资料并重置口令</b>
            <em>按本次数据改写姓名/角色/口令</em>
          </button>
        </div>

        <div className="m-im-subhead">默认口令（行内没写密码时使用）</div>
        <div className="m-im-pwd">
          <input
            type={pwdShown ? 'text' : 'password'}
            value={defaultPwd}
            placeholder="留空表示每行必须自带密码"
            autoComplete="new-password"
            onChange={(e) => {
              setDefaultPwd(e.target.value);
              reset();
            }}
          />
          <button type="button" onClick={() => setPwdShown((v) => !v)}>
            {pwdShown ? '隐藏' : '显示'}
          </button>
        </div>

        <button
          type="button"
          className={`m-pb-sw m-im-sw${allowWeak ? ' on' : ''}`}
          onClick={() => {
            setAllowWeak((v) => !v);
            reset();
          }}
        >
          <i />
          允许弱口令（仅演示 / 测试账号）
        </button>
        <div className="m-hint">
          口令默认要求「≥10 位 + 大小写 + 数字 + 符号」；放开策略会跳过该检查。
        </div>
      </div>

      {weakOnly && (
        <div className="m-card m-im-warn">
          <b>失败行全部是口令不合规</b>
          <p>导入的口令需满足「≥10 位 + 大小写 + 数字 + 符号」。测试账号可临时放开策略。</p>
          <button
            type="button"
            className="m-gr-submit"
            onClick={() => {
              setAllowWeak(true);
              run(true, 'check', true);
            }}
          >
            允许弱口令并重新校验
          </button>
        </div>
      )}

      {/* ---------------- 3. 预检结果 ---------------- */}
      {preview && !result && (
        <div ref={checkRef} id="m-im-check">
          <PlanBlock
            title="3. 预检结果"
            sub="未写库，确认后才生效"
            plan={preview}
            filter={filter}
            setFilter={(f) => {
              setFilter(f);
              setShown(PAGE);
            }}
            rows={rows}
            shown={shown}
            more={() => setShown((n) => n + PAGE)}
          />
        </div>
      )}

      {/* ---------------- 4. 导入结果 ---------------- */}
      {result && (
        <div ref={resultRef} id="m-im-result">
          <PlanBlock
            title="4. 导入结果"
            sub="已写入账号库"
            plan={result}
            filter={filter}
            setFilter={(f) => {
              setFilter(f);
              setShown(PAGE);
            }}
            rows={rows}
            shown={shown}
            more={() => setShown((n) => n + PAGE)}
          />
          {result.summary.failed > 0 && (
            <div className="m-im-tip">
              失败行不必手改文件：直接「重试失败行」原样重投，已成功的行会按「账号已存在」跳过。
            </div>
          )}
        </div>
      )}

      {/* ---------------- 吸底操作 ---------------- */}
      <div className="m-im-bar">
        {!result ? (
          <>
            <button
              type="button"
              className="m-mg-act"
              disabled={!!busy || !text.trim()}
              onClick={() => run(true, 'check')}
            >
              {busy === 'check' ? '预检中…' : '预检'}
            </button>
            <button
              type="button"
              className="m-gr-submit"
              disabled={!!busy || !preview || preview.summary.ok === 0}
              onClick={askImport}
            >
              {busy === 'import' ? '导入中…' : `确认导入${preview?.summary.ok ? `（${preview.summary.ok} 行）` : ''}`}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="m-mg-act" disabled={!!busy} onClick={() => run(true, 'check')}>
              <ReloadOutlined /> 重新预检
            </button>
            {result.summary.failed > 0 ? (
              <button type="button" className="m-gr-submit" disabled={!!busy} onClick={() => run(false, 'retry')}>
                {busy === 'retry' ? '重试中…' : `重试失败行（${result.summary.failed}）`}
              </button>
            ) : (
              <button
                type="button"
                className="m-gr-submit"
                onClick={async () => {
                  const ok = await download(`账户导入报告-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(result.items));
                  if (!ok) msg.warning('当前环境无法直接保存文件');
                }}
              >
                导出报告
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** 预检 / 结果共用一个块：四格统计 + 原因分布 + 筛选 + 明细卡（分批渲染） */
function PlanBlock({
  title, sub, plan, filter, setFilter, rows, shown, more
}: {
  title: string;
  sub: string;
  plan: ImportPlan;
  filter: 'all' | 'ok' | 'fail' | 'skip';
  setFilter: (f: 'all' | 'ok' | 'fail' | 'skip') => void;
  rows: (ImportItem & { id: string })[];
  shown: number;
  more: () => void;
}) {
  const s = plan.summary;
  const list = rows.slice(0, shown);
  const left = rows.length - list.length;

  return (
    <>
      <div className="m-card">
        <div className="m-card-title">
          {title}
          <span className="m-sub">{sub}</span>
        </div>
        <div className="m-sc-stats m-im-stats">
          <div className="m-sc-stat">
            <span>总行数</span>
            <b>{s.total}<i>行</i></b>
          </div>
          <div className="m-sc-stat">
            <span>{plan.dryRun ? '可创建' : '成功'}</span>
            <b className="ok">{s.ok}<i>行</i></b>
          </div>
          <div className="m-sc-stat">
            <span>跳过</span>
            <b>{s.skipped}<i>行</i></b>
          </div>
          <div className="m-sc-stat">
            <span>失败</span>
            <b className={s.failed ? 'bad' : ''}>{s.failed}<i>行</i></b>
          </div>
        </div>
        <div className="m-hint" style={{ marginTop: 6 }}>
          {plan.dryRun
            ? `重复策略：${plan.mode === 'update' ? '覆盖更新' : '跳过保留'}；预检不写库。`
            : `本次已按「${plan.mode === 'update' ? '覆盖更新' : '跳过保留'}」写库，含新建 ${s.created} 行、更新 ${s.updated} 行。`}
        </div>

        {s.reasons.length > 0 && (
          <>
            <div className="m-divider" />
            <div className="m-im-subhead" style={{ marginTop: 0 }}>
              原因分布 · 共 {s.reasons.reduce((n, r) => n + r.count, 0)} 行需要关注
            </div>
            <div className="m-im-reasons">
              {s.reasons.map((r) => (
                <span key={r.code} className={`m-badge ${r.action === 'fail' || r.action === 'failed' ? 'bad' : ''}`}>
                  {r.label} × {r.count}
                </span>
              ))}
            </div>
          </>
        )}
      </div>

      <div className="m-card">
        <div className="m-chips m-im-filters">
          {([
            ['all', `全部 ${s.total}`],
            ['ok', `成功 ${s.ok}`],
            ['skip', `跳过 ${s.skipped}`],
            ['fail', `失败 ${s.failed}`]
          ] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              className={`m-chip${filter === k ? ' on' : ''}`}
              onClick={() => setFilter(k)}
            >
              {label}
            </button>
          ))}
        </div>

        {list.length === 0 ? (
          <div className="m-hint" style={{ padding: '14px 0', textAlign: 'center' }}>
            没有符合条件的行
          </div>
        ) : (
          <div className="m-im-list">
            {list.map((r) => (
              <div
                key={r.id}
                className={`m-im-row${isFail(r.action) ? ' bad' : ''}${isSkip(r.action) ? ' skip' : ''}`}
              >
                <div className="m-im-row-top">
                  <span className="no">#{r.line}</span>
                  <span className="acc">{r.account || '—'}</span>
                  <span className={`m-badge ${STATUS_META[r.action]?.tone || ''}`}>
                    {STATUS_META[r.action]?.label || r.action}
                  </span>
                </div>
                <div className="m-im-row-sub">
                  {r.name || '—'} · {roleLabel(r.role)}
                </div>
                {(r.reason || r.detail) && (
                  <div className="m-im-row-reason">
                    {r.reason || '—'}
                    {r.detail ? ` · ${r.detail}` : ''}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {left > 0 && (
          <button type="button" className="m-wb-more" onClick={more}>
            加载更多（还剩 {left} 行）
          </button>
        )}
        {rows.length > 0 && (
          <div className="m-hint" style={{ marginTop: 8 }}>
            当前 {list.length} / {rows.length} 行
          </div>
        )}
      </div>
    </>
  );
}
