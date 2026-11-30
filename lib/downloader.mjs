import { createWriteStream } from 'node:fs';
import { mkdir, rename, stat, truncate } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const ALLOWED_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com']);
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

// 校验失败抛 code=EINVAL，调用方据此映射成 400 而不是 500
export function assertMediaUrl(value) {
  let url;
  try { url = new URL(value); } catch { url = null; }
  if (!url || url.protocol !== 'https:' || !ALLOWED_HOSTS.has(url.hostname)) {
    const error = new Error('只允许下载 X 官方媒体域名');
    error.code = 'EINVAL';
    throw error;
  }
  return url;
}

export function safePart(value, fallback) {
  const part = String(value || '').replace(/[^\w\-_.]/g, '_').slice(0, 200);
  if (!part || part === '.' || part === '..') return fallback;
  return part;
}

async function fileSize(file) {
  try {
    return (await stat(file)).size;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

function expectedBytes(response, offset) {
  const range = response.headers.get('content-range');
  const match = range?.match(/\/(\d+)$/);
  if (match) return Number(match[1]);
  const rawLength = response.headers.get('content-length');
  if (rawLength == null || rawLength === '') return null;
  const length = Number(rawLength);
  return Number.isFinite(length) && length >= 0 ? offset + length : null;
}

function rangeStart(response) {
  const match = response.headers.get('content-range')?.match(/^bytes\s+(\d+)-/i);
  return match ? Number(match[1]) : null;
}

function retryDelay(headers, attempt) {
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds * 1000, 0), 15 * 60 * 1000);
    const date = new Date(retryAfter).getTime();
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 15 * 60 * 1000);
  }
  return Math.min((attempt + 1) ** 2 * 1000, 30000);
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener('abort', aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      reject(new DOMException('Aborted', 'AbortError'));
    }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

function linkSignal(signal, timeoutMs) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    },
  };
}

async function discardBody(response) {
  try { await response.body?.cancel(); } catch {}
}

/**
 * 下载到项目内目录。.part 保留不完整文件，下次用 Range 续传；只有完整响应才改名。
 * fetchImpl / sleepImpl 用于离线测试，不影响浏览器静态资源。
 */
export async function downloadToDisk({
  url,
  username,
  filename,
  rootDir,
  signal,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  maxRetries = 3,
  timeoutMs = 45000,
}) {
  const mediaUrl = assertMediaUrl(url);
  const account = safePart(username, 'unknown');
  const name = safePart(filename, 'media.bin');
  const root = path.resolve(rootDir);
  const directory = path.resolve(root, account);
  if (!directory.startsWith(root + path.sep)) throw new Error('下载目录无效');
  await mkdir(directory, { recursive: true });

  const destination = path.join(directory, name);
  const partial = destination + '.part';
  if (await fileSize(destination) > 0) {
    return { status: 'skipped', filePath: destination, bytes: await fileSize(destination) };
  }

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const linked = linkSignal(signal, timeoutMs);
    let offset = await fileSize(partial);
    try {
      const headers = offset > 0 ? { range: `bytes=${offset}-` } : {};
      const response = await fetchImpl(mediaUrl.href, {
        headers,
        signal: linked.signal,
        redirect: 'follow',
      });

      if (response.status === 416 && offset > 0) {
        await discardBody(response);
        await truncate(partial, 0);
        throw new Error('服务器不接受续传位置，已重新下载');
      }
      if (RETRYABLE_STATUS.has(response.status)) {
        await discardBody(response);
        const error = new Error(`HTTP ${response.status}`);
        error.retryable = true;
        error.delay = retryDelay(response.headers, attempt);
        throw error;
      }
      if (!response.ok) {
        await discardBody(response);
        throw new Error(`HTTP ${response.status}`);
      }
      if ((response.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
        await discardBody(response);
        throw new Error('媒体地址返回了 HTML，而不是文件');
      }

      const append = response.status === 206 && offset > 0;
      const start = rangeStart(response);
      if (start != null && start !== (append ? offset : 0)) {
        await discardBody(response);
        await truncate(partial, 0);
        throw new Error('服务器返回的分片位置与请求不一致，已重新下载');
      }
      if (!append) offset = 0;
      const expected = expectedBytes(response, offset);
      if (!response.body) throw new Error('响应没有文件内容');
      await pipeline(
        Readable.fromWeb(response.body),
        createWriteStream(partial, { flags: append ? 'a' : 'w' }),
      );
      const bytes = await fileSize(partial);
      if (bytes === 0) throw new Error('下载结果为空');
      if (expected != null && bytes !== expected) {
        throw new Error(`文件不完整：${bytes}/${expected} 字节`);
      }
      await rename(partial, destination);
      return { status: 'done', filePath: destination, bytes };
    } catch (error) {
      lastError = error;
      const aborted = signal?.aborted || error.name === 'AbortError';
      if (aborted) throw error;
      const retryable = error.retryable === true || !/^HTTP \d+$/.test(error.message);
      if (!retryable || attempt >= maxRetries) break;
      await sleepImpl(error.delay ?? Math.min((attempt + 1) ** 2 * 1000, 30000), signal);
    } finally {
      linked.dispose();
    }
  }
  throw lastError || new Error('下载失败');
}
