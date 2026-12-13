/**
 * 移动端改版预览服务（零依赖）
 *
 * 目的：把 `exam-front-react` 的生产构建产物挂到一个公网地址上，方便用手机直接看效果。
 * 为什么不是纯静态托管：
 *   构建产物里的接口都是同源相对路径（/yjapi、/sso、/files、/events，见 .env.production），
 *   需要用服务端把它们反代到现有生产后端；走服务端代理还能绕开
 *   「https 页面请求 http 接口会被浏览器按混合内容拦截」的问题（后端目前只有 80 端口）。
 *
 * 只做三件事：静态文件、SPA 兜底、四个前缀的反向代理。不含任何业务逻辑。
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const ROOT = path.join(__dirname, 'public');

/** 后端地址：默认指向当前生产机，可用 UPSTREAM 环境变量整体替换（换成 https 时会自动切换实现） */
const UPSTREAM = new URL(process.env.UPSTREAM || 'http://8.134.60.240');
const PROXY_PREFIXES = ['/yjapi', '/sso', '/files', '/events'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf'
};

const HOP_BY_HOP = [
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host'
];

function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({ 'Cache-Control': 'no-store' }, headers || {}));
  res.end(body);
}

/** 首页与深链统一回 index.html（React Router 的 basename 是 /yj，交给前端自己匹配） */
function serveIndex(res) {
  fs.readFile(path.join(ROOT, 'index.html'), (err, buf) => {
    if (err) return send(res, 500, 'index.html missing', { 'Content-Type': 'text/plain; charset=utf-8' });
    send(res, 200, buf, { 'Content-Type': MIME['.html'] });
  });
}

function serveStatic(req, res, pathname) {
  // 先解一次 URI 编码，再规范化，避免 ../ 穿越到 public 外面
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, 'bad path', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  const file = path.join(ROOT, path.normalize(rel));
  if (!file.startsWith(ROOT)) return send(res, 403, 'forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return serveIndex(res);
    // 带 hash 的 assets 可以长缓存；其余（index.html）不缓存，保证改版后刷新即最新
    const hashed = /\/assets\//.test(rel) && /-[A-Za-z0-9_-]{6,}\./.test(rel);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function proxy(req, res) {
  const client = UPSTREAM.protocol === 'https:' ? https : http;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.includes(k.toLowerCase())) headers[k] = v;
  }
  headers.host = UPSTREAM.host;

  const upstreamReq = client.request(
    {
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port || (UPSTREAM.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers
    },
    (upstreamRes) => {
      const out = {};
      for (const [k, v] of Object.entries(upstreamRes.headers)) {
        if (!HOP_BY_HOP.includes(k.toLowerCase())) out[k] = v;
      }
      res.writeHead(upstreamRes.statusCode || 502, out);
      upstreamRes.pipe(res);
    }
  );

  upstreamReq.on('error', (e) => {
    console.error('[proxy]', req.method, req.url, '-', e.message);
    if (!res.headersSent) {
      send(res, 502, JSON.stringify({ code: 'BAD_GATEWAY', message: '后端暂不可达：' + e.message }), {
        'Content-Type': 'application/json; charset=utf-8'
      });
    } else {
      res.destroy();
    }
  });

  req.pipe(upstreamReq);
}

const server = http.createServer((req, res) => {
  const pathname = (req.url || '/').split('?')[0];

  if (pathname === '/__health') {
    return send(res, 200, JSON.stringify({ ok: true, upstream: UPSTREAM.origin }), {
      'Content-Type': 'application/json; charset=utf-8'
    });
  }

  if (PROXY_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'))) {
    return proxy(req, res);
  }

  // 根路径直接进大厅：BrowserRouter 的 basename 是 /yj，根路径不在其下会白屏
  if (pathname === '/' || pathname === '') {
    res.writeHead(302, { Location: '/yj/hall', 'Cache-Control': 'no-store' });
    return res.end();
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`preview server on http://${HOST}:${PORT}  upstream=${UPSTREAM.origin}`);
});
