import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLauncher, extractQueryIds, findBundleUrls, resolveQueryIds } from '../lib/server.mjs';

let server;
let port;
let downloadDir;
let fetchImpl;

const gqlUrl = 'https://api.x.com/graphql/abc/UserTweets?variables=%7B%7D';
const bundleUrl = 'https://abs.twimg.com/responsive-web/client-web/main.a1b2c3d4.js';

beforeAll(async () => {
  downloadDir = await mkdtemp(path.join(os.tmpdir(), 'xmd-launcher-'));
  fetchImpl = vi.fn(async () => new Response('{}'));
  ({ server } = createLauncher({ downloadDir, fetchImpl, version: '0.0.0-test' }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});
afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  await rm(downloadDir, { recursive: true, force: true });
});
afterEach(() => fetchImpl.mockReset());

function raw(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function json(method, urlPath, body, headers = {}) {
  return raw(method, urlPath, {
    headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(result => ({ ...result, json: result.body ? JSON.parse(result.body) : null }));
}

describe('本机启动器：访问控制', () => {
  test('健康检查暴露版本与保存目录', async () => {
    const result = await json('GET', '/api/health');
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ ok: true, version: '0.0.0-test', downloadDir: path.basename(downloadDir) });
  });

  test('非本机 Host（DNS 重绑定）一律拒绝', async () => {
    const result = await raw('GET', '/api/health', { headers: { host: 'evil.example:80' } });
    expect(result.status).toBe(403);
  });

  test('API 的 POST 必须带本机 Origin，拒绝其它网站驱动', async () => {
    expect((await json('POST', '/api/gql', { url: gqlUrl, cookie: 'ct0=a' }, { origin: '' })).status).toBe(403);
    expect((await json('POST', '/api/gql', { url: gqlUrl, cookie: 'ct0=a' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('本机启动器：静态托管', () => {
  test('首页与工具脚本可访问', async () => {
    const home = await raw('GET', '/');
    expect(home.status).toBe(200);
    expect(home.body).toContain('<html');
    const utils = await raw('GET', '/lib/utils.js');
    expect(utils.status).toBe(200);
    expect(utils.body).toContain('XMD_Utils');
  });

  test('目录穿越、仓库内部目录与非 GET 方法被拒绝', async () => {
    expect((await raw('GET', '/..%2f..%2fsecret.txt')).status).toBe(403);
    expect((await raw('GET', '/.git/config')).status).toBe(403);
    expect((await raw('GET', '/tests/package.json')).status).toBe(403);
    expect((await raw('POST', '/index.html')).status).toBe(405);
    expect((await raw('GET', '/nope.html')).status).toBe(404);
  });
});

describe('本机启动器：GraphQL 代理', () => {
  test('服务端补齐 Cookie 与 CSRF 头，并把结果回传页面', async () => {
    fetchImpl.mockResolvedValue(new Response(JSON.stringify({ data: { user: {} } }), {
      status: 200, headers: { 'x-rate-limit-remaining': '48', 'x-rate-limit-reset': '1700000000' },
    }));
    const result = await json('POST', '/api/gql', { url: gqlUrl, cookie: 'ct0=csrf123; auth_token=abc', bearer: 'B' });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({ status: 200, body: { data: { user: {} } } });
    expect(result.json.rateLimit).toEqual({ remaining: '48', reset: '1700000000', retryAfter: undefined });

    const [target, init] = fetchImpl.mock.calls[0];
    expect(target).toBe(gqlUrl);
    expect(init.headers.cookie).toBe('ct0=csrf123; auth_token=abc');
    expect(init.headers['x-csrf-token']).toBe('csrf123');
    expect(init.headers.authorization).toBe('Bearer B');
  });

  test('只代理 X 的 GraphQL 地址，且必须带 Cookie', async () => {
    expect((await json('POST', '/api/gql', { url: 'https://example.com/x', cookie: 'a' })).status).toBe(400);
    expect((await json('POST', '/api/gql', { url: 'https://api.x.com/1.1/other', cookie: 'a' })).status).toBe(400);
    expect((await json('POST', '/api/gql', { url: gqlUrl })).status).toBe(400);
    expect((await json('POST', '/api/gql', { url: gqlUrl, cookie: 'a' }, { 'content-type': 'text/plain' })).status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('上游 429 原样透传给页面，由页面决定重试节奏', async () => {
    fetchImpl.mockResolvedValue(new Response('{"errors":[]}', { status: 429, headers: { 'retry-after': '12' } }));
    const result = await json('POST', '/api/gql', { url: gqlUrl, cookie: 'ct0=a' });
    expect(result.json).toMatchObject({ status: 429, rateLimit: { retryAfter: '12' } });
  });
});

describe('本机启动器：落盘与续传清单', () => {
  test('下载请求真正写入磁盘，并能按账号列出', async () => {
    fetchImpl.mockResolvedValue(new Response('jpegdata', {
      status: 200, headers: { 'content-length': '8', 'content-type': 'image/jpeg' },
    }));
    const payload = { url: 'https://pbs.twimg.com/media/abc.jpg', username: 'alice', filename: 'alice_1_1.jpg' };
    const result = await json('POST', '/api/download', payload);
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: 'done', file: 'alice/alice_1_1.jpg', bytes: 8 });
    expect(await readFile(path.join(downloadDir, 'alice', 'alice_1_1.jpg'), 'utf8')).toBe('jpegdata');

    const list = await json('GET', '/api/ls?user=alice');
    expect(list.json).toEqual({ files: [{ name: 'alice_1_1.jpg', size: 8 }] });
    expect((await json('GET', '/api/ls?user=nobody')).json).toEqual({ files: [] });
    expect((await json('GET', '/api/ls')).status).toBe(400);
  });

  test('非法下载目标与上游失败返回明确错误', async () => {
    fetchImpl.mockResolvedValue(new Response('x', { status: 404 }));
    const bad = await json('POST', '/api/download', { url: 'https://evil.example/a.jpg', username: 'a', filename: 'a.jpg' });
    expect(bad.status).toBe(400);
    const missing = await json('POST', '/api/download', { url: 'https://pbs.twimg.com/media/none.jpg', username: 'a', filename: 'a.jpg' });
    expect(missing.status).toBe(500);
    expect(missing.json.error).toMatch(/HTTP 404/);
  });
});

describe('本机启动器：queryId 自愈', () => {
  const bundle = 'a({queryId:"id-user",operationName:"UserByScreenName"});' +
    'b({queryId:"id-tweets",operationName:"UserTweets"});' +
    'c({queryId:"id-media",operationName:"UserMedia"});' +
    'd({queryId:"id-other",operationName:"SearchTimeline"});' +
    'e({queryId:"id-tweets-later",operationName:"UserTweets"});';

  test('从 bundle 中提取已知接口的 queryId，取首次出现的值', () => {
    expect(extractQueryIds(bundle)).toEqual({
      UserByScreenName: 'id-user', UserTweets: 'id-tweets', UserMedia: 'id-media',
    });
    expect(extractQueryIds('nothing here')).toEqual({});
  });

  test('从主页 HTML 中找到前端 bundle 地址并去重', () => {
    const html = `<script src="${bundleUrl}"></script><script src="${bundleUrl}"></script>` +
      '<script src="https://abs.twimg.com/responsive-web/client-web/ondemand.s.9.js"></script>' +
      '<script src="https://abs.twimg.com/responsive-web/client-web/endpoints.zz9.js"></script>';
    expect(findBundleUrls(html)).toEqual([bundleUrl, 'https://abs.twimg.com/responsive-web/client-web/endpoints.zz9.js']);
  });

  test('带 Cookie 拉取主页与 bundle，解析出全部接口', async () => {
    fetchImpl.mockImplementation(async (url, init) => {
      if (url.startsWith('https://x.com/')) {
        expect(init.headers.cookie).toBe('ct0=a; auth_token=b');
        expect(init.headers['x-csrf-token']).toBe('a');
        return new Response(`<script src="${bundleUrl}"></script>`);
      }
      return new Response(bundle);
    });
    const queries = await resolveQueryIds({ cookie: 'ct0=a; auth_token=b', bearer: 'B', fetchImpl });
    expect(queries).toEqual({
      UserByScreenName: 'id-user', UserTweets: 'id-tweets', UserMedia: 'id-media',
    });
  });

  test('解析不到时抛出可读错误，而不是返回空对象', async () => {
    fetchImpl.mockResolvedValue(new Response('<html>login wall</html>'));
    await expect(resolveQueryIds({ cookie: 'ct0=a', bearer: 'B', fetchImpl })).rejects.toThrow('bundle');
  });
});
