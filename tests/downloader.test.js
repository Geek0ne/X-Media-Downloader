import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadToDisk } from '../lib/downloader.mjs';

const url = 'https://pbs.twimg.com/media/test.jpg';
let root;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'xmd-downloader-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function args(fetchImpl, extra = {}) {
  return {
    url, username: 'alice', filename: 'alice_1_1.jpg', rootDir: root,
    fetchImpl, sleepImpl: async () => {}, ...extra,
  };
}

async function fileSize(file) {
  try { return (await stat(file)).size; } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

describe('可靠落盘下载', () => {
  test('完整文件从网络流写入，成功后才生成正式文件', async () => {
    const result = await downloadToDisk(args(async () => new Response('abcdef', {
      status: 200, headers: { 'content-length': '6', 'content-type': 'image/jpeg' },
    })));
    expect(result.status).toBe('done');
    expect(await readFile(result.filePath, 'utf8')).toBe('abcdef');
    await expect(stat(result.filePath + '.part')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('网络中断后保留 .part，下一次用 Range 续传且内容完整', async () => {
    const ranges = [];
    const partial = path.join(root, 'alice', 'alice_1_1.jpg.part');
    const fetchImpl = vi.fn(async (_url, options) => {
      ranges.push(options.headers.range || '');
      if (ranges.length === 1) {
        return new Response(new ReadableStream({
          // 先确认分片真的写到磁盘，再模拟连接断开
          async pull(controller) {
            controller.enqueue(new TextEncoder().encode('abc'));
            for (let i = 0; i < 200 && await fileSize(partial) < 3; i++) {
              await new Promise(resolve => setTimeout(resolve, 5));
            }
            controller.error(new Error('connection reset'));
          },
        }), { status: 200, headers: { 'content-length': '6' } });
      }
      return new Response('def', {
        status: 206,
        headers: { 'content-range': 'bytes 3-5/6', 'content-type': 'image/jpeg' },
      });
    });
    const result = await downloadToDisk(args(fetchImpl));
    expect(ranges).toEqual(['', 'bytes=3-']);
    expect(await readFile(result.filePath, 'utf8')).toBe('abcdef');
  });

  test('服务器忽略 Range 时从头写入，不把完整文件追加到旧分片', async () => {
    const directory = path.join(root, 'alice');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'alice_1_1.jpg.part'), 'bad');
    let range;
    const result = await downloadToDisk(args(async (_url, options) => {
      range = options.headers.range;
      return new Response('good', { status: 200, headers: { 'content-length': '4' } });
    }));
    expect(range).toBe('bytes=3-');
    expect(await readFile(result.filePath, 'utf8')).toBe('good');
  });

  test('续传分片起点与请求不一致时丢弃重下，不拼接出损坏文件', async () => {
    const directory = path.join(root, 'alice');
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'alice_1_1.jpg.part'), 'bad');
    const responses = [
      new Response('cd', { status: 206, headers: { 'content-range': 'bytes 2-3/6' } }),
      new Response('abcdef', { status: 200, headers: { 'content-length': '6' } }),
    ];
    let call = 0;
    const ranges = [];
    const result = await downloadToDisk(args(async (_url, options) => {
      ranges.push(options.headers.range || '');
      return responses[call++];
    }));
    expect(ranges).toEqual(['bytes=3-', '']);
    expect(await readFile(result.filePath, 'utf8')).toBe('abcdef');
  });

  test('未请求分片却只拿到部分内容，最终仍以完整文件为准', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/6' } }))
      .mockResolvedValueOnce(new Response('def', { status: 206, headers: { 'content-range': 'bytes 3-5/6' } }));
    const result = await downloadToDisk(args(fetchImpl));
    expect(await readFile(result.filePath, 'utf8')).toBe('abcdef');
  });

  test('已存在的非空文件跳过，不重复消耗网络', async () => {
    const first = await downloadToDisk(args(async () => new Response('ok')));
    const fetchImpl = vi.fn();
    const second = await downloadToDisk(args(fetchImpl));
    expect(second.status).toBe('skipped');
    expect(second.filePath).toBe(first.filePath);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('限流响应服从 Retry-After，然后重试同一文件', async () => {
    const sleeps = [];
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 500, headers: { 'retry-after': '7' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const result = await downloadToDisk(args(fetchImpl, {
      sleepImpl: async (ms) => sleeps.push(ms),
    }));
    expect(result.status).toBe('done');
    expect(sleeps).toEqual([7000]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('HTML 错误页不伪装成媒体文件', async () => {
    await expect(downloadToDisk(args(async () => new Response('<h1>login</h1>', {
      status: 200, headers: { 'content-type': 'text/html' },
    }), { maxRetries: 0 }))).rejects.toThrow('HTML');
    await expect(stat(path.join(root, 'alice', 'alice_1_1.jpg'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  test('非官方媒体地址直接拒绝', async () => {
    await expect(downloadToDisk(args(async () => new Response('x'), {
      url: 'https://example.com/private', maxRetries: 0,
    }))).rejects.toThrow('官方媒体域名');
  });
});
