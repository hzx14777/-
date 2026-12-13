/* 静态服务器：模拟 Capacitor 本地服务（http://localhost 根路径 + SPA 回退），用于 APK 产物冒烟 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = process.argv[2] || path.resolve('dist-app');
const PORT = Number(process.argv[3] || 5199);
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

http
  .createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    let file = path.join(ROOT, url === '/' ? 'index.html' : url);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      /* SPA 回退：无扩展名的一律回 index.html（Capacitor WebViewLocalServer 同样行为） */
      if (!path.extname(url)) file = path.join(ROOT, 'index.html');
    }
    if (!fs.existsSync(file)) {
      res.writeHead(404);
      return res.end('not found: ' + url);
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  })
  .listen(PORT, '127.0.0.1', () => console.log('serving', ROOT, 'on', PORT));
