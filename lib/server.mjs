#!/usr/bin/env node
// 本机启动器：只监听 127.0.0.1，零依赖。
//   1) 托管静态页面
//   2) /api/gql            代理 GraphQL（服务端补 Cookie / CSRF 头，浏览器里设不了）
//   3) /api/resolve-queries 从 X 前端 bundle 解析最新 queryId，hash 过期自愈
//   4) /api/download       媒体流式落盘，支持断点续传
//   5) /api/ls             列出已落盘文件，换浏览器也能续传
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { spawn, execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadToDisk, safePart } from './downloader.mjs';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const OPERATION_NAMES = ['UserByScreenName', 'UserTweets', 'UserMedia', 'Bookmarks', 'Following'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};
const BLOCKED_SEGMENTS = /(?:^|\/)(?:\.git|node_modules|tests|downloads)(?:\/|$)/;

function httpError(status, message) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  if (!/^application\/json/i.test(req.headers['content-type'] || '')) throw httpError(400, '只接受 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw httpError(400, '请求体不是合法 JSON');
  }
}

function isLoopbackHost(host) {
  return /^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(String(host || ''));
}

export function upstreamHeaders({ cookie, bearer }) {
  const headers = {
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    authorization: `Bearer ${bearer}`,
    'user-agent': BROWSER_UA,
    referer: 'https://x.com/',
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-client-language': 'en',
  };
  const value = String(cookie || '').trim();
  if (value) {
    headers.cookie = value;
    const ct0 = /(?:^|;\s*)ct0=([^;]+)/.exec(value)?.[1];
    if (ct0) headers['x-csrf-token'] = ct0;
  }
  return headers;
}

export function extractQueryIds(source) {
  const ids = {};
  const re = /queryId:"([^"]+)",operationName:"([A-Za-z]+)"/g;
  let match;
  while ((match = re.exec(source))) {
    if (OPERATION_NAMES.includes(match[2]) && !ids[match[2]]) ids[match[2]] = match[1];
  }
  return ids;
}

export function findBundleUrls(html) {
  const urls = new Set();
  const re = /https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/(?:main|endpoints|api|bundle)\.[\w-]+\.js/g;
  let match;
  while ((match = re.exec(html))) urls.add(match[0]);
  return [...urls];
}

export async function resolveQueryIds({ cookie, bearer, fetchImpl = fetch }) {
  const headers = upstreamHeaders({ cookie, bearer });
  const home = await fetchImpl('https://x.com/?lang=en', {
    headers: { ...headers, accept: 'text/html' },
    signal: AbortSignal.timeout(30000),
  });
  if (!home.ok) throw new Error(`X 主页返回 ${home.status}`);
  const urls = findBundleUrls(await home.text());
  if (!urls.length) throw new Error('X 主页里没有找到前端 bundle 地址');
  const ids = {};
  for (const url of urls) {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(60000) });
    if (!res.ok) continue;
    Object.assign(ids, extractQueryIds(await res.text()));
    if (OPERATION_NAMES.every(name => ids[name])) break;
  }
  if (!Object.keys(ids).length) throw new Error('未能从 X 前端解析出 queryId');
  return ids;
}

async function serveStatic(url, res, rootDir, head) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  if (BLOCKED_SEGMENTS.test(pathname)) throw httpError(403, '禁止访问');
  const file = path.resolve(rootDir, '.' + pathname);
  if (!file.startsWith(rootDir + path.sep)) throw httpError(403, '禁止访问');
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw httpError(404, '文件不存在');
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': info.size,
    'cache-control': 'no-cache',
  });
  if (head) return res.end();
  createReadStream(file).on('error', () => res.destroy()).pipe(res);
}

export function createLauncher({
  rootDir = PROJECT_ROOT,
  downloadDir = path.join(PROJECT_ROOT, 'downloads'),
  fetchImpl = fetch,
  version = '',
} = {}) {
  const isOriginAllowed = (req) => {
    const expected = `http://${req.headers.host}`;
    const origin = req.headers.origin;
    return req.method === 'POST' ? origin === expected : !origin || origin === expected;
  };
  // 客户端断开（点了停止）就终止上游请求
  const abortOnClose = (res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(new DOMException('Aborted', 'AbortError')); });
    return controller.signal;
  };

  async function handleApi(req, res, url) {
    if (!isOriginAllowed(req)) throw httpError(403, '拒绝跨站请求');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /api/health') {
      return sendJson(res, 200, { ok: true, version, downloadDir: path.basename(downloadDir) });
    }

    if (route === 'POST /api/gql') {
      const body = await readJson(req);
      let target;
      try { target = new URL(String(body.url || '')); } catch { throw httpError(400, '目标地址无效'); }
      if (target.origin !== 'https://api.x.com' || !/^\/graphql\/[^/]+\/[A-Za-z]+$/.test(target.pathname)) {
        throw httpError(400, '只允许代理 X 的 GraphQL 接口');
      }
      const cookie = String(body.cookie || '').trim();
      if (!cookie) throw httpError(400, '缺少 Cookie');
      const upstream = await fetchImpl(target.href, {
        headers: upstreamHeaders({ cookie, bearer: body.bearer }),
        signal: abortOnClose(res),
      });
      const text = await upstream.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON 原样返回 */ }
      const pick = (name) => upstream.headers.get(name) ?? undefined;
      return sendJson(res, 200, {
        status: upstream.status,
        body: parsed ?? text,
        rateLimit: {
          remaining: pick('x-rate-limit-remaining'),
          reset: pick('x-rate-limit-reset'),
          retryAfter: pick('retry-after'),
        },
      });
    }

    if (route === 'POST /api/resolve-queries') {
      const body = await readJson(req);
      if (!String(body.cookie || '').trim()) throw httpError(400, '缺少 Cookie');
      return sendJson(res, 200, {
        queries: await resolveQueryIds({ cookie: body.cookie, bearer: body.bearer, fetchImpl }),
      });
    }

    if (route === 'POST /api/download') {
      const body = await readJson(req);
      const result = await downloadToDisk({
        url: String(body.url || ''),
        username: String(body.username || ''),
        filename: String(body.filename || ''),
        rootDir: downloadDir,
        fetchImpl,
        signal: abortOnClose(res),
      }).catch((error) => {
        if (error.code === 'EINVAL') error.statusCode = 400;
        throw error;
      });
      return sendJson(res, 200, {
        status: result.status,
        bytes: result.bytes,
        file: path.relative(downloadDir, result.filePath).split(path.sep).join('/'),
      });
    }

    if (route === 'GET /api/ls') {
      const user = safePart(url.searchParams.get('user') || '', '');
      if (!user) throw httpError(400, '缺少 user');
      const directory = path.join(downloadDir, user);
      const names = await readdir(directory).catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const files = [];
      for (const name of names) {
        if (name.endsWith('.part')) continue;
        const info = await stat(path.join(directory, name)).catch(() => null);
        if (info?.isFile() && info.size > 0) files.push({ name, size: info.size });
      }
      return sendJson(res, 200, { files });
    }

    throw httpError(404, '接口不存在');
  }

  async function handle(req, res) {
    try {
      if (!isLoopbackHost(req.headers.host)) throw httpError(403, '只允许通过 127.0.0.1 访问');
      const url = new URL(req.url, 'http://placeholder');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'Method Not Allowed');
      return await serveStatic(url, res, rootDir, req.method === 'HEAD');
    } catch (error) {
      if (res.headersSent) return res.end();
      return sendJson(res, error.statusCode || 500, { error: error.message || '服务器错误' });
    }
  }

  const server = createServer((req, res) => { handle(req, res); });
  return { server, downloadDir };
}

function openBrowser(url) {
  const [command, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--no-open') args.noOpen = true;
    else if (token === '--no-proxy') args.noProxy = true;
    else if (token === '--port' || token === '--dir' || token === '--proxy') args[token.slice(2)] = argv[++i];
    else if (token.startsWith('--port=')) args.port = token.slice(7);
    else if (token.startsWith('--dir=')) args.dir = token.slice(6);
    else if (token.startsWith('--proxy=')) args.proxy = token.slice(8);
  }
  return args;
}

const listen = (server, port) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server.address().port));
});

const PROXY_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];
const REG_INTERNET_SETTINGS = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

// Windows 系统代理（Clash / v2rayN 等会设置）；读不到就当作没有
function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  const query = (name) => {
    try {
      return execFileSync('reg', ['query', REG_INTERNET_SETTINGS, '/v', name], {
        encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch { return ''; }
  };
  if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(query('ProxyEnable'))) return '';
  const value = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(query('ProxyServer'))?.[1]?.trim();
  if (!value) return '';
  const target = /https=([^;]+)/i.exec(value)?.[1] || /http=([^;]+)/i.exec(value)?.[1] || value;
  return /:\/\//.test(target) ? target : `http://${target}`;
}

// Node 的 fetch 默认不读 HTTP(S)_PROXY，且开关 NODE_USE_ENV_PROXY 只在进程启动时生效，
// 所以需要代理时在这里用正确的环境变量重启自己一次（Node ≥ 22.21）。
function bootstrapProxy(args) {
  if (args.noProxy || args.proxy === '') {
    for (const key of PROXY_KEYS) delete process.env[key];
    return { reexec: false, proxy: '' };
  }
  let proxy = args.proxy || PROXY_KEYS.map(k => process.env[k]).find(Boolean) || '';
  let source = args.proxy ? '命令行' : (proxy ? '环境变量' : '');
  if (!proxy && !process.env.XMD_NO_REEXEC) {
    proxy = readWindowsSystemProxy();
    source = proxy ? 'Windows 系统代理' : '';
  }
  if (!proxy) return { reexec: false, proxy: '' };
  if (!/^https?:\/\/./i.test(proxy)) proxy = `http://${proxy}`;
  if (process.env.XMD_NO_REEXEC) return { reexec: false, proxy, source };
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 21)) {
    console.warn(`检测到代理（${source}：${proxy}），但 Node ${process.versions.node} 的 fetch 不支持代理，请升级到 Node ≥ 22.21`);
    return { reexec: false, proxy: '', source: '' };
  }
  return { reexec: true, proxy, source };
}

async function main(argv) {
  const args = parseArgs(argv);
  const { reexec, proxy, source } = bootstrapProxy(args);
  if (reexec) {
    const child = spawn(process.execPath, ['--no-warnings=UNDICI-EHPA', ...process.argv.slice(1)], {
      stdio: 'inherit',
      env: {
        ...process.env,
        XMD_NO_REEXEC: '1',
        NODE_USE_ENV_PROXY: '1',
        HTTPS_PROXY: proxy,
        HTTP_PROXY: proxy,
        https_proxy: proxy,
        http_proxy: proxy,
        NO_PROXY: '127.0.0.1,localhost,::1',
        no_proxy: '127.0.0.1,localhost,::1',
      },
    });
    child.on('error', (error) => { console.error(`启动失败：${error.message}`); process.exit(1); });
    child.on('exit', (code) => process.exit(code ?? 0));
    return;
  }

  let version = '';
  try { version = JSON.parse(await readFile(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version; } catch { /* 可选 */ }
  const downloadDir = path.resolve(args.dir || path.join(PROJECT_ROOT, 'downloads'));
  const { server } = createLauncher({ downloadDir, version });
  const preferred = Number(args.port) || 8787;
  let port;
  try {
    for (let candidate = preferred; candidate < preferred + 10; candidate++) {
      try { port = await listen(server, candidate); break; } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
      }
    }
    if (!port) throw new Error(`${preferred} 及其后 9 个端口都被占用`);
  } catch (error) {
    console.error(`启动失败：${error.message}`);
    process.exit(1);
  }

  const url = `http://127.0.0.1:${port}/`;
  console.log(`\n  X Media Downloader ${version ? 'v' + version : ''}\n  页面：${url}\n  保存目录：${downloadDir}\n  只监听本机，按 Ctrl+C 退出`);
  console.log(proxy
    ? `  代理：${source} → ${proxy}（不想走代理可加 --no-proxy）\n`
    : '  代理：未启用（需要时加 --proxy http://127.0.0.1:7890）\n');
  if (!args.noOpen) openBrowser(url);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
