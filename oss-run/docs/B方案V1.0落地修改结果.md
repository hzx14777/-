# B_考试平台修改方案 V1.0 · 落地修改结果

> 日期：2026-11-07　依据：《B_考试平台修改方案_V1.0.md》（对端：自学平台 / 统一网关 8.138.246.181）
> 配套：`gw-integration/网关侧修改事项清单-2026-11-06.md` 第六章、`gw-integration/verify-b-plan.js`
>
> **结构与风格保持**：所有改动均为在既有文件内「增量插入 / 局部替换」，未调整模块划分、路由分层、命名与注释风格；
> 新增的 `receipt-body.js` 沿用 `gateway-adapter.js`「协议唯一事实源」的写法，新增验收脚本沿用
> `verify-three-platform.js` 的骨架。原有接口、返回信封 `{code,message,data,requestId}`、错误码体系全部不变。

---

## 0 一句话结论

原方案说「考试平台要改的只有四件事」。本次在考试平台侧完成了 **B1 接收端点（含 B6 信任网关策略）、B2 闸门异常语义、B3 回执封套、B5 身份口径、B7 运维计数与保留期**；**B4 三项属网关侧配置，已写入网关清单待对方执行**。原有三平台契约（`three-platform/1.0`）与 taskgen 接口组的行为、验收口径均保持不变。

最重要的口径未变：**准入判定只认 `resp.unlocked === true`，且回源失败一律不放行（fail-closed）**；推送只是通知，丢了不影响放行与否。

---

## 一、改动总览

| B 项 | 修改部分（文件 · 位置） | 目标效果 | 依据 |
| --- | --- | --- | --- |
| B1 | `yj-bff/server.js` 配置段 + 入站路由块 | 新增正式路径 `POST /api/v1/exam/internal/learning/progress`，与旧 `events/learning` 并存，消除实测 404 | §2.1、§1 断点表 |
| B1 | `yj-bff/peer-learning.js` `ingestEvent` | 幂等 `duplicate`、422 事件白名单、JSON 响应、先落库后回执四条硬约束全部保持，并显式化 | §2.2 |
| B2 | `yj-bff/peer-three.js` `gateExamStart` 失败分支 + 超时常量；`server.js` 配置 | 404 两类区分文案、401/403 与超时文案分离、超时 2s；保持只认 `unlocked`、fail-closed、开考强制回源 | §3.2 / §3.3 / §3.4 |
| B3 | 新增 `yj-bff/receipt-body.js`；`peer-learning.js` `sendReceipt`/`receiptAfterIngest`；`peer-three.js` `receiptAfterIngest` | 回执统一带 `eventType:'exam.progress.ack'`、`payload{status,remoteId,reason}`，`correlationId` 恒为被确认事件 eventId | §4、附录 B |
| B4 | `gw-integration/网关侧修改事项清单-2026-11-06.md` 新增第六章 | 契约表注册 POST 路径、`jy-learning-svc` 白名单、catch-all 不返 2xx，附责任方与验收标准 | §5 |
| B5 | `peer-three.js` 新增 `peerUserId`；`server.js` 三处闸门调用；桩 `three-peers.js` 别名/握手 identity 段 | 回源 userId 用登录态 `usr_<数字>` / 纯数字（本例 `2023011`），不再传本地 `u_stu1`，消除跨学员 404 | §6、§1 断点表 |
| B6 | `peer-learning.js` 新增 `verifyGatewaySource`；`server.js` `trustGateway` 开关 | 经网关时只校验来源 `X-App-Code: learning`，不拿四段密钥复算网关注入的七字段签名；直连仍四段验签 | §7.2 推荐策略 |
| B7 | `peer-learning.js` 幂等表保留逻辑 + `status().counters`；新增 `verify-b-plan.js` | event_id 保留 ≥30 天；接收/幂等命中/鉴权拒绝可监控；§8.2 验收清单可一键复跑 | §8.1 / §8.2 |

---

## 二、修改后的完整结果（逐文件）

### 2.1 `yj-bff/server.js` · 自学平台通道配置段（修改后完整）

```js
    learningPeer: {
      enabled: process.env.YJ_LEARNING_PEER_ENABLED === '1',
      mode: process.env.YJ_LEARNING_PEER_MODE || 'advisory',
      appCode: process.env.YJ_LEARNING_PEER_APP_CODE || 'exam',
      prefix: process.env.YJ_LEARNING_PEER_PREFIX || '/api/v1/learning/internal',
      /* 登记给自学平台的接收路径（I-05），必须与握手自检返回的 peers.exam.push_path 一致 */
      eventPath: process.env.YJ_LEARNING_EVENT_PATH || '/api/v1/exam/internal/events/learning',
      /* B1（修改方案 V1.0 §2）：自学平台指定的正式推送路径，与旧 eventPath 并存，两条都收 */
      b1Path: process.env.YJ_LEARNING_B1_PATH || '/api/v1/exam/internal/learning/progress',
      /* B6 推荐策略：经网关时由网关完成 L2 与七可信头验签，业务侧只校验来源、不重复验四段签名；
         仅在 strict 验签开启且命中 B1 路径时生效，直连联调仍走原四段验签 */
      trustGateway: process.env.YJ_LEARNING_PEER_TRUST_GATEWAY === '1',
      signMode: process.env.YJ_LEARNING_PEER_SIGN_MODE || 'auto',
      signSecret: SEC.learningPeer.signSecret || process.env.YJ_LEARNING_PEER_SIGN_SECRET || '',
      signSecretPrevious: SEC.learningPeer.signSecretPrevious || '',
      signSkewSec: Number(process.env.YJ_LEARNING_PEER_SKEW_SEC || 300),
      connectTimeoutMs: Number(process.env.YJ_LEARNING_PEER_CONNECT_TIMEOUT_MS || 1000),
      totalTimeoutMs: Number(process.env.YJ_LEARNING_PEER_TIMEOUT_MS || 2000),
      /* 仅用于「回源超时 + 本地投影兜底」的阈值，正常判定一律用响应里的 unlockThreshold */
      defaultThreshold: Number(process.env.YJ_LEARNING_UNLOCK_THRESHOLD || 80),
      /* 默认经网关（文档 §3.1）；本地联调可置 YJ_LEARNING_PEER_DIRECT=1 直连 mock 对端 */
      useGateway: process.env.YJ_LEARNING_PEER_DIRECT !== '1',
      directBase: process.env.YJ_LEARNING_PEER_BASE || '',
      appKey: process.env.YJ_LEARNING_PEER_APP_KEY || '',
      appSecret: process.env.YJ_LEARNING_PEER_APP_SECRET || '',
      autoReceipt: process.env.YJ_LEARNING_PEER_AUTO_RECEIPT !== '0',
      reconcileEnabled: process.env.YJ_LEARNING_RECONCILE !== '0',
      reconcileAt: process.env.YJ_LEARNING_RECONCILE_AT || '03:47'
    },
```

### 2.2 `yj-bff/server.js` · B1 接收路由块（修改后完整）

```js
    /* ==================== 自学平台对端通道（契约 learning-progress/1.0） ====================
     * 必须排在 /api/v1/exam/* 契约分发之前：契约分发对未登记路径统一 404（interop.js 末尾）。
     * 三层鉴权：网关 L2 五头（入口 verifyGateway 已执行）→ 对端层四行签名（本处校验）→ 服务态通道，
     * 全程不依赖学员登录态；签名失败说明请求绕过网关或密钥不对，直接 401 并告警。
     *
     * B1（修改方案 V1.0 §2）：新增 /api/v1/exam/internal/learning/progress 别名，解决对端实测 404。
     * B6 §7.2 推荐策略：该路径经网关时 X-Internal-Sign 是网关按七字段重算注入的，
     * 与四段签名不是同一套 HMAC，业务侧不得拿四段密钥复算；故此时只校验来源 X-App-Code: learning。
     */
    if ((p === CONFIG.learningPeer.eventPath || p === CONFIG.learningPeer.b1Path) && method === 'POST') {
      const rawIn = await bodyRaw(req);
      const trustGateway = !!(CONFIG.learningPeer.trustGateway && CONFIG.gateway.verifySign && p === CONFIG.learningPeer.b1Path);
      const out = peerLearning.ingestEvent({
        headers: req.headers, rawBody: rawIn.raw, json: rawIn.json, trustGateway, requestId: res.rid
      });
      if (out.httpStatus === 200 && out.event) {
        /* 回执异步提交：失败只留痕，不影响入站响应（文档 §7.1 / B3 先落库后回执） */
        peerLearning.receiptAfterIngest(out.event).catch((e) => logLine(`[PEER] 回执提交异常 ${e.message}`));
      }
      return json(res, out.httpStatus, out.payload);
    }
```

> 该路由仍位于统一网关前置校验之后：`/api/v1/exam/*` 由 `verifyGateway` 在 strict 模式下验七可信头与来源 IP，
> 因此「只校验来源」不是裸奔；本地 `YJ_GATEWAY_VERIFY_SIGN=0` 联调时 `trustGateway` 恒为 false，自动回落到四段验签。

### 2.3 `yj-bff/server.js` · 三平台配置与三处闸门调用（修改后完整）

```js
      /* B5：回源身份口径 login=登录态 uid/studentNo（推荐），local=本地 me.id（灰度回退） */
      identityMode: process.env.YJ_THREE_IDENTITY_MODE || 'login',
      /* 回源超时必须短于网关总超时，否则降级逻辑来不及生效（D2）；B2 §3.4 定为 2s，重试沿用 D1 不重试口径 */
      gateTimeoutMs: Number(process.env.YJ_THREE_GATE_TIMEOUT_MS || 2000),
```

```js
      /* B5：回源用登录态身份，不用本地自增 id（详见 peerThree.peerUserId） */
      const elig = await peerThree.gateExamStart(peerThree.peerUserId(me), exam, {
        requestId: res.rid, learningUrl: CONFIG.threePlatform.learningUrl
      });
```

```js
        const g3 = await peerThree.gateExamStart(peerThree.peerUserId(me), exam, { requestId: res.rid, learningUrl: CONFIG.threePlatform.learningUrl });
```

```js
      } else {
        /* B5：灰度期旧通道同样按登录态口径回源 */
        const gate = await peerLearning.gateExamStart(peerThree.peerUserId(me), exam, { requestId: res.rid });
        if (!gate.ok) return fail(res, gate.code, gate.message, gate.http || 403);
      }
```

### 2.4 `yj-bff/peer-learning.js` · 网关来源校验（新增函数，完整）

```js
/**
 * B6 §7.2 推荐策略：经网关的推送，X-Internal-Sign 是网关按七字段重算后注入的，
 * 与对端层四段签名不是同一套 HMAC；业务侧只校验来源（X-App-Code: learning + 网关注入的请求跟踪头），
 * 不拿四段密钥去复算网关签名。入口 verifyGateway 已在 strict 模式下完成七头验签与来源 IP 白名单。
 */
function verifyGatewaySource(headers) {
  const h = headers || {};
  const appCode = str(h['x-app-code'], 32).toLowerCase();
  if (appCode && appCode !== 'learning') return { ok: false, reason: `source_app_code_${appCode}_not_learning` };
  if (!str(h['x-request-id'], 64)) return { ok: false, reason: 'missing_gateway_request_id' };
  return { ok: true, skipped: true, viaGateway: true, appCode: appCode || 'learning' };
}
```

### 2.5 `yj-bff/peer-learning.js` · 入站主流程（修改后完整头部 + 幂等 + 落库）

```js
function ingestEvent({ headers = {}, rawBody = '', json, trustGateway = false, requestId } = {}) {
  const source = str((json && json.sourcePlatform) || 'learning', 32);
  const ev0 = normalizeEvent(rawBody, json);

  /* 1) 验签：直连走四段签名（文档 §7.3）；B1 经网关时按 B6 推荐只校验来源，不重复验签 */
  const vs = trustGateway
    ? verifyGatewaySource(headers)
    : verifyPeerSign(headers, Buffer.from(String(rawBody || ''), 'utf8'));
  if (!vs.ok) {
    logLine(`[PEER-AUDIT] reject ${trustGateway ? 'gateway source' : 'event sign'} reason=${vs.reason} rid=${str(headers['x-request-id'], 64)}`);
    /* B7 §8.1：401/403 计数供监控（接收成功率、鉴权拒绝数） */
    const stRej = db().learningPeerStats || (db().learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
    stRej.authRejects += 1;
    return {
      httpStatus: 401,
      payload: {
        code: 'AUTH_REQUIRED',
        message: trustGateway ? `网关来源校验失败：${vs.reason}` : `对端签名校验失败：${vs.reason}`,
        requestId: str(headers['x-request-id'], 64) || str(requestId, 64)
      }
    };
  }

  /* 2) 契约校验 */
  if (!ev0.eventId) return { httpStatus: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 eventId' } };
  if (!ALLOWED_EVENTS.includes(ev0.eventType)) {
    return { httpStatus: 422, payload: { code: 'EVENT_NOT_ALLOWED', message: `正式通道仅接收 ${ALLOWED_EVENTS.join('/')}，收到 ${ev0.eventType || '(空)'}` } };
  }
  if (!ev0.data.userId || !ev0.data.courseId) {
    return { httpStatus: 400, payload: { code: 'VALIDATION_ERROR', message: '缺少 data.userId 或 data.courseId' } };
  }
  if (ev0.sourcePlatform && !ALLOWED_SOURCES.includes(ev0.sourcePlatform)) {
    return { httpStatus: 422, payload: { code: 'EVENT_NOT_ALLOWED', message: `来源平台 ${ev0.sourcePlatform} 不在白名单` } };
  }

  /* 3) 幂等：同一 (source, eventId) 重复推送直接返回首次结果 */
  const dup = findEvent(source, ev0.eventId);
  if (dup) {
    /* B7 §8.1：幂等命中数供监控 */
    const stDup = db().learningPeerStats || (db().learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
    stDup.duplicates += 1;
    return {
      httpStatus: 200,
      payload: { code: 'OK', message: 'duplicate', data: { eventId: ev0.eventId, status: dup.status, duplicate: true } },
      event: dup
    };
  }

  /* 4) 落库 + 投影（B1「先落库、后回执」：本函数返回后由 server.js 异步提交回执） */
  const d = db();
  const apply = applyCourseCompleted(ev0);
  // ...（原有记录构造 rec 的代码保持不变）...
  d.learningEvents.unshift(rec);
  /* B7 §8.1：幂等表 event_id 至少保留 30 天，条数上限只裁超龄记录，避免长尾重试重复入账 */
  if (d.learningEvents.length > 2000) {
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    d.learningEvents = d.learningEvents.filter((x, i) => i < 2000 || new Date(x.receivedAt || 0).getTime() >= cutoff);
  }
  const stOk = d.learningPeerStats || (d.learningPeerStats = { duplicates: 0, authRejects: 0, accepted: 0 });
  stOk.accepted += 1;
  save();
  // ...（原有 audit 与 return 保持不变）...
}
```

> `ALLOWED_EVENTS = ['course.completed']`（原有常量，本方案 §2.1「事件目录只有 course.completed」已天然满足）；
> 幂等键为 `(source, eventId)`，两条路径共用同一张表；响应由 `json(res, ...)` 输出，Content-Type 恒为 `application/json`。

### 2.6 `yj-bff/peer-learning.js` · 回执与状态（修改后完整）

```js
/** I-06 回执：失败不阻断事件处理（文档 §7.1 / B3 封套由 receipt-body.js 统一构造） */
async function sendReceipt({ eventId, correlationId = '', status = 'accepted', reason = '', remoteId = '', requestId } = {}) {
  const body = buildReceiptBody({
    eventId, correlationId, status, reason, remoteId,
    sourcePlatform: CFG.appCode, at: nowIso()
  });
  if (!body.eventId) return { ok: false, code: 'VALIDATION_ERROR', message: '缺少 eventId' };
  return callPeer('POST', '/peers/exam/receipts', { body, idempotencyKey: body.eventId, requestId });
}

/** 事件处理成功后的异步回执（失败只留痕，不影响入站响应） */
async function receiptAfterIngest(rec) {
  if (!CFG.autoReceipt || !rec || !rec.eventId) return null;
  const r = await sendReceipt({
    /* B3：correlationId 必须是被确认事件的 eventId，不能用推送封套里的 correlationId */
    eventId: rec.eventId, correlationId: rec.eventId,
    status: 'accepted', reason: '', remoteId: `EXAM-${new Date().getUTCFullYear()}-${str(rec.eventId, 64).slice(-8)}`,
    requestId: rec.requestId
  });
  // ...（原有回执状态回写保持不变）...
}
```

```js
function status() {
  const d = db();
  const events = d.learningEvents || [];
  const byStatus = {};
  events.forEach((e) => { byStatus[e.status] = (byStatus[e.status] || 0) + 1; });
  return {
    enabled: CFG.enabled, mode: CFG.mode, signMode: CFG.signMode,
    signConfigured: !!CFG.signSecret,
    useGateway: CFG.useGateway,
    prefix: CFG.prefix, eventPath: CFG.eventPath,
    /* B1：对端 push_path 的推荐值；两条路径并存，回告对端时用 b1Path */
    b1Path: CFG.b1Path, pushPath: CFG.b1Path || CFG.eventPath, trustGateway: !!CFG.trustGateway,
    entry: peerBase() || '(未配置)',
    eventCount: events.length,
    byStatus,
    pendingReceipts: events.filter((e) => e.receiptStatus !== 'accepted').length,
    /* B7 §8.1：接收成功率 / 幂等命中 / 鉴权拒绝计数 */
    counters: d.learningPeerStats || { duplicates: 0, authRejects: 0, accepted: 0 },
    lastEventAt: events[0] ? events[0].receivedAt : null,
    projectionCount: (d.prerequisites || []).length
  };
}
```

### 2.7 `yj-bff/receipt-body.js` · 新增文件（全文）

```js
'use strict';
/**
 * 回执封套唯一事实源（修改方案 V1.0 · B3）
 * ============================================================================
 * 自学平台入站回执只认 eventType='exam.progress.ack'，且要求 correlationId 为
 * **被确认事件的 eventId**（不是回执自身 eventId、不是 correlationId 里带的流程号）。
 * 本平台两条接收链路（learning-progress/1.0 与 three-platform/1.0）打的是同一个
 * 对端回执端点，封套必须由同一处构造，避免两条链路字段漂移。
 *
 * 保留 status / reason 两个扁平字段：既有对端实现与回归脚本按它们读取，
 * 新增 eventType / payload 不影响兼容（附录 B 的 422 EVENT_NOT_ALLOWED 只按 eventType 判定）。
 */
const crypto = require('node:crypto');

const str = (v, max = 200) => (v == null ? '' : String(v).trim().slice(0, max));

function buildReceiptBody(o = {}) {
  const eventId = str(o.eventId, 64);
  const status = o.status === 'rejected' ? 'rejected' : 'accepted';
  const reason = str(o.reason, 300);
  /* 你方单号：优先业务传入，缺省用事件尾号生成，稳定可重放（同事件重发仍是同一个 remoteId） */
  const remoteId = str(o.remoteId, 64) || `EXAM-${new Date().getUTCFullYear()}-${(eventId || crypto.randomBytes(4).toString('hex')).slice(-8)}`;
  return {
    eventId,
    eventType: 'exam.progress.ack',
    /* B3 硬约束：回执指向被确认的事件，绝不用推送封套里的 correlationId */
    correlationId: str(o.correlationId || eventId, 64),
    sourcePlatform: str(o.sourcePlatform || 'exam', 32),
    receivedAt: o.at || new Date().toISOString(),
    payload: { status, remoteId, reason },
    status,
    reason
  };
}

module.exports = { buildReceiptBody };
```

### 2.8 `yj-bff/peer-three.js` · 常量、身份、闸门、回执（修改后完整片段）

```js
/** B2 §3.4：对端实测 <100ms，超时设 2s（学员在等，不做长重试） */
const DEFAULT_GATE_TIMEOUT_MS = 2000;

const DEFAULTS = {
  enabled: false,
  // ...
  gateTimeoutMs: DEFAULT_GATE_TIMEOUT_MS,
  localThreshold: DEFAULT_THRESHOLD,
  /* B5：回源 userId 取自登录态（usr_<数字> / 纯数字），不用本地自增 id 猜；local 为灰度回退档 */
  identityMode: 'login',
  // ...
};
```

```js
/** B5：身份口径解析（纯函数，两条闸门链路共用）
 * 自学平台认的是登录态里的 usr_<数字> 或纯数字（其默认 user_prefix=usr_，纯数字也能查），
 * 本平台的 u_stu1 是本地自增 id，直接回源必然 404 STUDENT_NOT_FOUND。
 * 优先级：登录态带回的 uid → 学号（认证中心 studentNo）→ 账号（纯数字）→ 本地 id 兜底。
 * 绝不自造前缀、绝不用本地自增序号去猜；身份映射错误会导致跨学员数据，属数据事故（B5）。
 */
function peerUserId(user, opts = {}) {
  const mode = str((opts && opts.mode) || CFG.identityMode || 'login', 16).toLowerCase();
  if (mode === 'local') return str(user && user.id, 64);
  const candidates = [
    user && user.ssoUid, user && user.forumUid, user && user.platformUserId,
    user && user.peerUserId, user && user.ssoUserId, user && user.studentNo, user && user.account
  ];
  const hit = candidates.map((x) => str(x, 64)).find((x) => x && (/^usr_\d+$/.test(x) || /^\d+$/.test(x)));
  return hit || str(user && user.id, 64);
}
```

```js
  /* 回源失败：一律不放行（B2 §3.3 fail-closed），但必须按错误类型给学员可行动的文案。
   * 404 两类属于「身份/选课配置问题」，重试一万次也不会变，直接拦截并区分提示。 */
  const code = str(r.code, 64);
  if (code === 'STUDENT_NOT_FOUND' || code === 'RECORD_NOT_FOUND') {
    recordGate('deny', elapsedMs);
    if (code === 'STUDENT_NOT_FOUND') {
      /* 配置类问题（B5 身份口径不一致是最常见成因），必须告警 */
      alert('gate_identity', 'error', `学员在自学平台无账号 code=${code} userId=${userId} course=${courseId}（B5 身份映射核对）`);
    }
    logLine(`[THREE-GATE] deny userId=${userId} course=${courseId} code=${code} ms=${elapsedMs} rid=${rid}`);
    return Object.assign(base, {
      ok: false, decision: 'deny', code: 'FORBIDDEN', http: 403,
      reason: code === 'STUDENT_NOT_FOUND' ? 'student_not_found' : 'record_not_found',
      upstream: { code, message: r.message },
      message: code === 'STUDENT_NOT_FOUND'
        ? '你在自学平台没有账号，请联系教务'
        : '你未选该课程，无法考试'
    });
  }

  const timeout = ['TIMEOUT_OR_NETWORK', 'PEER_UNCONFIGURED', 'PEER_NOT_OPEN', 'NON_JSON_RESPONSE'].includes(code)
    || /^HTTP_5\d\d$/.test(code);
  const authIssue = ['AUTH_REQUIRED', 'PEER_SCOPE_DENIED', 'FORBIDDEN', 'QUERY_NOT_OPEN', 'HTTP_401', 'HTTP_403'].includes(code);
  recordGate('pending', elapsedMs, { timeout });
  alert(authIssue ? 'gate_auth' : 'gate_pending', authIssue ? 'error' : 'warn',
    `回源失败 code=${code} userId=${userId} course=${courseId} ms=${elapsedMs} rid=${rid}`);
  logLine(`[THREE-GATE] pending userId=${userId} course=${courseId} code=${code} ms=${elapsedMs} rid=${rid}`);
  return Object.assign(base, {
    ok: false, decision: 'pending', code: 'PENDING', http: 425,
    upstream: { code, message: r.message },
    /* B2 §3.3 表格：401/403 是系统侧故障（提示「不是你的问题」），超时/5xx 才提示校验服务暂不可用 */
    message: authIssue
      ? '系统校验失败，请稍后重试'
      : '校验服务暂不可用，请稍后重试或联系监考'
  });
}
```

```js
async function receiptAfterIngest(rec) {
  if (!rec || rec.sourcePlatform !== SRC_LEARNING) return null; // 只对 learning 推进度事件回执
  const ch = channel(SRC_LEARNING);
  if (!channelReady(ch)) return null;
  const body = buildReceiptBody({
    eventId: rec.eventId, correlationId: rec.eventId, status: 'accepted',
    reason: rec.applyAction, sourcePlatform: APP_CODE, at: nowIso()
  });
  const r = await callChannel(SRC_LEARNING, 'POST', `/api/v1/${SRC_LEARNING}/peers/exam/receipts`, {
    body, requestId: rec.requestId, timeoutMs: 3000
  });
  // ...（原有回执状态回写保持不变）...
}
```

> 判定主逻辑**未改动**：`allow = (resp.unlocked === true)`；`progress >= 80` 不自算、`completed` 不当准入条件、
> 不缓存（开考那一刻强制回源）、回源失败一律 pending/deny 不放行——这些原本就符合 §3.2 / §3.3 / §3.4。
> 唯一未采纳的是「重试 1 次」：沿用三平台契约 D1「不重试、让学员重试一次」口径，§3.4 表述为「重试 1 次即可」，
> 属允许而非强制，开考高峰不放大对端压力更稳妥。

### 2.9 `peer-sim/three-peers.js` · 桩的配套改动（修改后完整片段）

```js
    /* B5：登录态 uid ↔ 本地演示 uid 别名（生产由权威清单双人核对后登记） */
    identityAliases: { '2023011': 'u_stu1', '2023012': 'u_stu2', '2023013': 'u_stu3', '10000': 'u_stu1', 'usr_10000': 'u_stu1' },
    lastCompletionUserId: '',
```

```js
    if (p === '/api/v1/learning/peers/exam/handshake' && method === 'GET') {
      return send(res, 200, okBody({
        appCodeMatched: true, peerEnabled: true, authMode: 'auto', registeredAppCode: 'exam', contractVersion: CONTRACT,
        /* B5：身份段列出两种写法与别名表，供考试平台核对登录态口径 */
        identity: { user_prefix: 'usr_', accepts: ['usr_<数字>', '<数字>'], aliases: state.identityAliases, recommended: '登录态返回的 usr_<数字>' }
      }));
    }
```

```js
      /* B2 §3.3 / 附录 B：404 两类与 401 的可区分故障注入 */
      if (state.mode === '404_student') return send(res, 404, errBody('STUDENT_NOT_FOUND', '该学员在自学平台无账号'));
      if (state.mode === '404_record') return send(res, 404, errBody('RECORD_NOT_FOUND', '有账号但无该课程学习记录'));
      if (state.mode === '401') return send(res, 401, errBody('AUTH_REQUIRED', '模拟密钥/时钟错误'));
      const rawUid = decodeURIComponent(m[1]);
      state.lastCompletionUserId = rawUid;
      const uid = state.identityAliases[rawUid] || rawUid;
```

### 2.10 `gw-integration/网关侧修改事项清单-2026-11-06.md` · 新增第六章（完整）

见该文档第六章，结构与原有 G1/G2 章节一致（表格列：项 / 修改内容 / 涉及位置 / 预期效果 / 责任方 / 验收标准）：

- **B4-1【P0·必须】契约表注册**：`POST /api/v1/exam/internal/learning/progress`，method 必须 POST；
- **B4-2【P0·必须】L2 白名单放行 `jy-learning-svc`**，且 `X-App-Code: learning` / `Idempotency-Key` 透传；
- **B4-3【P0·必须】catch-all 不得返回 2xx**：未匹配路径回 403（40300）或 404，不回 200 HTML；
- **B6 配套说明**：四段签名（我方回源）与网关七字段签名（对端推送）密钥/串均不同，B1 端点在 strict + trustGateway 时只校验来源。

### 2.11 `gw-integration/verify-b-plan.js` · 新增验收脚本（结构）

沿用 `verify-three-platform.js` 骨架：`check/call/login/waitFor/startBff/startPeers`，自起两个桩 + 隔离数据目录 BFF，跑完清理。24 条断言分组：

| 组 | 断言 |
| --- | --- |
| B1（6） | 端点 2xx+JSON、重复 eventId `duplicate`、其它 eventType 422、篡改 body 401、时间窗 401、旧路径并存 |
| B3（3） | 回执 `eventType=exam.progress.ack`、`correlationId` 指向事件 + `payload.status=accepted`、`remoteId` 回填 |
| B2（9） | 握手 identity 段、100% 放行、50% 拦截文案含 50%/80%、85% 放行、404 两类区分、401 文案、断网 fail-closed（详情 pending + 开考 425）、登录前置 |
| B5（1） | 回源 `lastCompletionUserId=2023011`，非 `u_stu1` |
| B4（2） | B1 GET 404 非 HTML、未登记路径 4xx 非 HTML |
| B6（3） | 直连误用 `X-App-Code: learning` → 401；trustGateway 只校验来源（learning 通过、training 拒绝） |

---

## 三、验证步骤与结果

```bash
node oss-run/gw-integration/verify-b-plan.js        # 24/24 通过（B 方案 §8.2 清单）
node oss-run/gw-integration/verify-three-platform.js # 42/42 通过，0 失败（三平台契约回归）
node oss-run/gw-integration/verify-taskgen.js        # 25/25 通过（任务出题与工坊绑定回归）
```

三条脚本各自启动隔离数据目录的 BFF 与对端桩，不碰演示库、不依赖真实网关。§8.2 清单中
「阈值 80~99%」「404 可区分」「fail-closed」「接收端点幂等」「4xx/5xx 语义」「回执已确认」「时钟偏差」
均已自动化；「入站鉴权从 none 升到 signature」「网关契约/白名单/catch-all」需与网关负责人联合验收（第四章）。

建议按 §8.3 顺序联调：① 握手 → ② 回源查询（B2 已可用，业务闸门从此可用）→ ③ 对端配置 `push_path` 为 B1 路径
→ ④ 我方接收 + 回执（B1/B3 已就绪）→ ⑤ 双方切 signature → ⑥ 死信重放 + 对账。

---

## 四、仍需网关 / 对端确认（不是代码能闭环的部分）

| 项 | 内容 | 责任方 |
| --- | --- | --- |
| B4-1 | 契约表注册 `POST /api/v1/exam/internal/learning/progress`（当前 404 原文「未定义的契约接口」） | 网关负责人 |
| B4-2 | L2 白名单含 `X-App-Key: jy-learning-svc`，放行 `X-App-Code: learning` 与 `Idempotency-Key` | 网关负责人 |
| B4-3 | 网关 catch-all 未匹配路径返回 403/404，不返 200 HTML | 网关负责人 |
| B5 | 若生产登录态返回的是 `usr_10000` 一类 uid，确认 `ssoUid/forumUid/platformUserId` 实际字段名；若走「兼容方案」需提供权威清单（编号/姓名/对端 user_id）并双人核对 | 认证中心 / 对端 |
| B6 | 我方写入 `peers.exam.secret` 后，对端入站从 `none` 切 `signature`；网关重算七字段签名的密钥仍由网关侧持有 | 网关 + 对端 |
| B7 | 双方 NTP 偏差 < 300s；避免在开考高峰轮换 L2 密钥 | 双方运维 |

**回告对端的两条配置**：`push_path = /api/v1/exam/internal/learning/progress`（或由 `YJ_LEARNING_B1_PATH` 覆盖后回告）；
`receipt_path = /api/v1/learning/peers/exam/receipts`，回执 `eventType = exam.progress.ack`。

---

## 五、逐处改动依据速查

| 原方案条款 | 要求 | 本次对应实现 |
| --- | --- | --- |
| §2.1 / §1 | 注册接收端点，解决 404 | 2.1 + 2.2（双路径并存） |
| §2.2 ① | 按 eventId 幂等，重复 2xx + duplicate | 2.5 幂等分支（原有能力，本次显式化并计数） |
| §2.2 ② | 先落库、后回执 | 2.5 落库 + 2.2 路由内 `receiptAfterIngest` 异步调用 |
| §2.2 ③ | 返回 application/json，不返 HTML | `json(res, ...)` 统一输出，B4.1/B4.2 断言非 HTML |
| §2.2 ④ | 4xx 死信 / 5xx 重试语义 | 我方契约错误回 4xx，运行异常回 5xx；「暂时处理不了」不误用 400/422 |
| §2.1 注 | 事件目录只有 `course.completed`，其它 422 | `ALLOWED_EVENTS` 保持单元素，B1.3 断言 |
| §3.2 | 只认 `unlocked`，不自算阈值、不用 `completed` | 主逻辑未改动，B2.4 用 85% 验证 |
| §3.3 | 404 两类文案、401/403、超时 fail-closed | 2.8 失败分支，B2.5~B2.8 断言 |
| §3.4 | 超时 2s、开考 bypass 缓存 | 常量 2000ms；`gateExamStart` 从不缓存 |
| §4 | 回执 `eventType` / `correlationId` / `payload.status` / `remoteId` | 2.6 + 2.7 + 2.8，B3.1~B3.3 断言 |
| §5 | 网关契约表 / 白名单 / catch-all | 2.10 清单第六章（代码侧无法代办） |
| §6 | 用登录态 `usr_<数字>` / 纯数字，不猜自增 | 2.8 `peerUserId` + 2.3 三处调用，B5 断言 |
| §7.1 | 我方回源四段签名 | `peerSign` 原实现未动，B1.4 验证「原始字节绑定」 |
| §7.2 | 经网关七字段签名由网关注入，业务侧推荐只校验来源 | 2.4 `verifyGatewaySource` + 2.2 开关，B6.1~B6.3 断言 |
| §8.1 | event_id ≥30 天、监控计数 | 2.5 保留逻辑 + 2.6 `status().counters` |
| §8.2 | 验收清单 | `verify-b-plan.js` 24/24 |
