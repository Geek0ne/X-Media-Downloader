// E2E：黑盒跑完整用户流程，所有 X 接口与媒体域名全部 mock，不碰真实网络。
// 覆盖：普通抓取（分页 + 转发/引用）、书签抓取、关注列表抓取、诊断面板、hash 高级设置、本机模式落盘。
import { test, expect } from '@playwright/test';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLauncher } from '../../lib/server.mjs';

// 1x1 透明 PNG，媒体域名 mock 用
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// ---------- mock 数据工厂 ----------

const userInfo = (id, screenName) => ({
  data: {
    user: {
      result: {
        rest_id: id,
        legacy: { name: `Name of ${screenName}`, screen_name: screenName },
      },
    },
  },
});

function photoTweet(id, text) {
  return {
    rest_id: id,
    legacy: {
      id_str: id,
      created_at: 'Wed Oct 10 20:19:24 +0000 2024',
      full_text: text,
      extended_entities: {
        media: [{
          type: 'photo',
          media_url_https: `https://pbs.twimg.com/media/${id}.jpg`,
          original_info: { width: 800, height: 600 },
        }],
      },
    },
  };
}

const asEntry = (payload) => ({
  entryId: `item-${Math.random().toString(36).slice(2)}`,
  content: {
    entryType: 'TimelineTimelineItem',
    itemContent: payload,
  },
});

const bottomCursor = (value) => ({
  entryId: 'cursor-bottom-0',
  content: { entryType: 'TimelineTimelineCursor', cursorType: 'Bottom', value },
});

// 与线上 UserMedia 响应同构：timeline_v2.timeline.instructions
const mediaTimeline = (tweets, cursor = null) => ({
  data: {
    user: {
      result: {
        timeline_v2: {
          timeline: {
            instructions: [{
              type: 'TimelineAddEntries',
              entries: cursor ? [...tweets.map(asTweetEntry), bottomCursor(cursor)] : tweets.map(asTweetEntry),
            }],
          },
        },
      },
    },
  },
});
const asTweetEntry = (t) => asEntry({ tweet_results: { result: t } });

// 帖子时间线：转发条目（TweetTimelineEntry 形态）、引用推文、纯文本推文
const retweetEntry = (original) => ({
  __typename: 'TweetTimelineEntry',
  tweet_results: { result: { ...original, core: { user_results: { result: { legacy: { screen_name: 'bob' } } } } } },
});
const quoteTweet = (own, quoted) => ({
  ...own,
  legacy: { ...own.legacy, quoted_status_result: { result: quoted } },
});
const textOnlyTweet = (id) => ({ rest_id: id, legacy: { id_str: id, full_text: 'just text' } });
const TWEETS_PAGE = [
  retweetEntry(photoTweet('555', 'retweeted photo')),
  quoteTweet(photoTweet('777', 'quote with photo'), photoTweet('888', 'quoted photo')),
  textOnlyTweet('999'),
];

// 与线上 Bookmarks 响应同构：bookmark_timeline_v2.timeline.instructions
const bookmarksTimeline = (tweets) => ({
  data: {
    bookmark_timeline_v2: {
      timeline: {
        instructions: [{ type: 'TimelineAddEntries', entries: tweets.map(asTweetEntry) }],
      },
    },
  },
});

function followingUser(id, screenName, name, bio) {
  return {
    rest_id: id,
    is_blue_verified: true,
    legacy: {
      screen_name: screenName,
      name,
      description: bio,
      followers_count: 1000 + Number(id),
      friends_count: 42,
      profile_image_url_https: `https://pbs.twimg.com/profile_images/${screenName}_normal.jpg`,
    },
  };
}

const followingTimeline = (users) => ({
  data: {
    user: {
      result: {
        timeline: {
          timeline: {
            instructions: [{
              type: 'TimelineAddEntries',
              entries: users.map((u) => asEntry({ user_results: { result: u } })),
            }],
          },
        },
      },
    },
  },
});

// ---------- mock 安装 ----------

async function installGraphqlMocks(page) {
  // UserMedia：两页，验证分页循环真的翻页了
  let mediaCalls = 0;
  await page.route('**/api.x.com/graphql/**/UserMedia?*', async (route) => {
    mediaCalls++;
    if (mediaCalls === 1) {
      await route.fulfill({ json: mediaTimeline(
        [photoTweet('101', 'first page tweet 1'), photoTweet('102', 'first page tweet 2')],
        'CURSOR_PAGE_2',
      ) });
    } else {
      await route.fulfill({ json: mediaTimeline([photoTweet('103', 'second page tweet')]) });
    }
  });

  await page.route('**/api.x.com/graphql/**/UserByScreenName?*', (route) =>
    route.fulfill({ json: userInfo('111', 'testuser') }));

  await page.route('**/api.x.com/graphql/**/UserTweets?*', (route) =>
    route.fulfill({ json: mediaTimeline(TWEETS_PAGE) }));

  await page.route('**/api.x.com/graphql/**/Bookmarks?*', (route) =>
    route.fulfill({ json: bookmarksTimeline([
      photoTweet('201', 'bookmarked tweet 1'),
      photoTweet('202', 'bookmarked tweet 2'),
    ]) }));

  await page.route('**/api.x.com/graphql/**/Following?*', (route) =>
    route.fulfill({ json: followingTimeline([
      followingUser('301', 'alice', 'Alice A', '第一关注'),
      followingUser('302', 'bob', 'Bob B', '第二关注'),
    ]) }));

  // 媒体与 CDN：本地 fulfill，避免用例依赖外网
  await page.route('**/pbs.twimg.com/**', (route) =>
    route.fulfill({ contentType: 'image/png', body: PNG_1PX }));
  await page.route('**/cdn.jsdelivr.net/**', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: '/* mocked */' }));
}

async function fillBasics(page) {
  await page.goto('/');
  await page.fill('#cookieInput', 'auth_token=test; ct0=test');
  await page.fill('#usernameInput', 'testuser');
}

async function logText(page) {
  return page.locator('#logArea').innerText();
}

// ---------- 用例 ----------

test.beforeEach(async ({ page }) => {
  await installGraphqlMocks(page);
});

test('页面加载：标题、四个 Tab、高级设置里的 4 个 hash 输入框都在', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveTitle(/X Media Downloader/i);
  await expect(page.locator('.tab')).toHaveCount(5);
  for (const tab of ['images', 'videos', 'gifs', 'comments', 'following']) {
    await expect(page.locator(`.tab[data-tab="${tab}"]`)).toBeAttached();
  }
  for (const input of ['hashUserInput', 'hashMediaInput', 'hashBookmarksInput', 'hashFollowingInput']) {
    await expect(page.locator(`#${input}`)).toBeAttached();
  }
});

test('普通抓取：分页循环拉满两页，媒体卡片渲染', async ({ page }) => {
  await fillBasics(page);
  await page.click('#fetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('6', { timeout: 15_000 });
  await expect(page.locator('#imageList .media-card, #imageList > *').first()).toBeVisible();
  await expect(page.locator('#mediaSection')).toBeVisible();
  expect(await logText(page)).toContain('抓取完成');
  expect(await logText(page)).toContain('6 图');
});

test('转发与引用：帖子时间线的媒体被收进来并标明来源', async ({ page }) => {
  await fillBasics(page);
  await page.click('#fetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('6', { timeout: 15_000 });
  // 555 是转发、888 是被引用的图；777 是账号自己发的引用推文，不打标
  await expect(page.locator('.media-badge')).toHaveCount(2);
  await expect(page.locator('.media-badge').filter({ hasText: '转发 @bob' })).toHaveCount(1);
  await expect(page.locator('.media-badge').filter({ hasText: '引用' })).toHaveCount(1);
  // 多图序号进入文件名，避免互相覆盖
  const names = await page.evaluate(() => [
    window.XMD_Utils.getFilename('testuser', { tweetId: '555', type: 'image', createdAt: 'Wed Oct 10 20:19:24 +0000 2024', mediaIndex: 1 }),
  ]);
  expect(names[0]).toBe('testuser_555_1_Wed_Oct_10.jpg');
});

test('关闭「包含转发」后不再请求帖子时间线', async ({ page }) => {
  let tweetsCalls = 0;
  await page.route('**/api.x.com/graphql/**/UserTweets?*', (route) => {
    tweetsCalls++;
    route.fulfill({ json: mediaTimeline(TWEETS_PAGE) });
  });
  await fillBasics(page);
  await page.uncheck('#includeRetweets');
  await page.click('#fetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('3', { timeout: 15_000 });
  expect(tweetsCalls).toBe(0);
  await expect(page.locator('.media-badge')).toHaveCount(0);
});

test('转发补抓失败不拖垮任务：媒体页结果保留并给出告警', async ({ page }) => {
  await page.route('**/api.x.com/graphql/**/UserTweets?*', (route) =>
    route.fulfill({ status: 404, json: { errors: [{ message: 'The requested resource does not exist' }] } }));
  await fillBasics(page);
  await page.click('#fetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('3', { timeout: 15_000 });
  const log = await logText(page);
  expect(log).toContain('转发/引用补抓失败');
  expect(log).toContain('抓取完成');
});

test('书签抓取：走 Bookmarks 接口，媒体进图片 Tab', async ({ page }) => {
  await fillBasics(page);
  await page.click('#bookmarkFetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('2', { timeout: 15_000 });
  const log = await logText(page);
  expect(log).toContain('书签');
  expect(log).toContain('书签抓取完成');
});

test('关注列表抓取：自动切到关注 Tab，卡片字段齐全', async ({ page }) => {
  await fillBasics(page);
  await page.click('#followingFetchBtn');
  const cards = page.locator('.follow-card');
  await expect(cards).toHaveCount(2, { timeout: 15_000 });
  await expect(page.locator('.tab[data-tab="following"]')).toHaveClass(/active/);
  await expect(page.locator('.follow-username').first()).toHaveText('@alice');
  await expect(page.locator('.follow-name a').first()).toHaveText('Alice A');
  await expect(page.locator('.follow-stats').first()).toContainText('粉丝 1,301');
  await expect(page.locator('.follow-card').first().locator('.follow-avatar')).toHaveAttribute(
    'src', /_400x400/);
});

test('关注列表导出：CSV 含 BOM 与中文表头', async ({ page }) => {
  await fillBasics(page);
  await page.click('#followingFetchBtn');
  await expect(page.locator('.follow-card').first()).toBeVisible({ timeout: 15_000 });
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#exportFollowingBtn'),
  ]);
  expect(download.suggestedFilename()).toMatch(/^following_testuser\.csv$/);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  const csv = Buffer.concat(chunks).toString('utf8');
  expect(csv.charCodeAt(0)).toBe(0xFEFF);
  expect(csv).toContain('用户名,昵称,粉丝数,关注数,认证,简介,主页');
  expect(csv).toContain('alice');
});

test('诊断面板：显示请求统计且失败不炸', async ({ page }) => {
  await fillBasics(page);
  await page.click('#fetchBtn');
  await expect(page.locator('#imageCount')).toHaveText('6', { timeout: 15_000 });
  await page.click('#monitorBtn');
  await expect(page.locator('#diagModal')).toBeVisible();
  await expect(page.locator('#diagBody')).toContainText('X 接口请求');
  await expect(page.locator('#diagBody')).toContainText('总请求');
  // UserByScreenName 1 次 + UserMedia 2 次 + UserTweets 1 次
  await expect(page.locator('#diagBody')).toContainText('UserMedia');
  await expect(page.locator('#diagBody')).toContainText('UserTweets');
  await page.click('#diagClose');
  await expect(page.locator('#diagModal')).toBeHidden();
});

test('高级设置：4 个 hash 可保存并写入 localStorage', async ({ page }) => {
  await page.goto('/');
  await page.click('#advancedToggle');
  await page.fill('#hashBookmarksInput', 'NEWBKHASH123');
  await page.fill('#hashFollowingInput', 'NEWFOHASH456');
  await page.click('#saveHashBtn');
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('xQueryHashes') || '{}'));
  expect(saved.Bookmarks).toBe('NEWBKHASH123');
  expect(saved.Following).toBe('NEWFOHASH456');
  expect(saved.UserMedia).toBeTruthy();
});

test('未填 Cookie 时点抓取给出提示，不发起请求', async ({ page }) => {
  await page.goto('/');
  let apiCalled = false;
  await page.unroute('**/api.x.com/**');
  await page.route('**/api.x.com/**', (route) => { apiCalled = true; return route.fulfill({ json: {} }); });
  await page.click('#fetchBtn');
  await expect(page.locator('.toast')).toContainText('Cookie');
  expect(apiCalled).toBe(false);
});

// ---------- 本机模式（npm start 启动器）----------

const EXPECTED_FILES = ['101', '102', '103', '555', '777', '888']
  .map(id => `testuser_${id}_1_Wed_Oct_10.jpg`);

test('本机模式：经启动器代理抓取，文件真正落盘，失败项可重试且不重复下载', async ({ page }) => {
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), 'xmd-e2e-'));
  let pbsCalls = 0;
  let failingIds = new Set(['103']);
  const proxiedHeaders = [];
  const fetchImpl = async (url, init = {}) => {
    if (url.startsWith('https://x.com/')) return new Response('login wall', { status: 401 });
    if (url.includes('/UserByScreenName?')) return Response.json(userInfo('111', 'testuser'));
    if (url.includes('/UserMedia?')) {
      proxiedHeaders.push(init.headers);
      // 按 URL 里的游标分页，而不是按调用次数：第二次抓取也要拿满两页
      return Response.json(url.includes('CURSOR_2')
        ? mediaTimeline([photoTweet('103', 'c')])
        : mediaTimeline([photoTweet('101', 'a'), photoTweet('102', 'b')], 'CURSOR_2'));
    }
    if (url.includes('/UserTweets?')) return Response.json(mediaTimeline(TWEETS_PAGE));
    if (url.startsWith('https://pbs.twimg.com/media/')) {
      pbsCalls++;
      const id = /media\/(\d+)\.jpg/.exec(url)?.[1];
      if (failingIds.has(id)) return new Response('nope', { status: 404 });
      return new Response(PNG_1PX, {
        status: 200,
        headers: { 'content-type': 'image/png', 'content-length': String(PNG_1PX.length) },
      });
    }
    throw new Error(`unexpected upstream ${url}`);
  };
  const { server } = createLauncher({ downloadDir, fetchImpl, version: 'e2e' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const filesOnDisk = async () => (await readdir(path.join(downloadDir, 'testuser'))).sort();
  page.on('dialog', (dialog) => dialog.accept());

  try {
    await page.goto(origin);
    await expect(page.locator('#launcherBanner')).toBeVisible();
    await expect(page.locator('#downloadAllBtn')).toHaveText(/本机/);
    await page.fill('#cookieInput', 'auth_token=tok; ct0=csrf1');
    await page.fill('#usernameInput', 'testuser');
    await page.click('#fetchBtn');
    await expect(page.locator('#imageCount')).toHaveText('6', { timeout: 15_000 });
    // 主页 401 → 自动解析 hash 优雅降级，抓取照常完成
    expect(await logText(page)).toContain('自动解析 hash 失败');
    expect(proxiedHeaders.length).toBeGreaterThan(0);
    expect(proxiedHeaders[0].cookie).toBe('auth_token=tok; ct0=csrf1');
    expect(proxiedHeaders[0]['x-csrf-token']).toBe('csrf1');

    // 第一轮：103 的上游 404 → 5 个成功、1 个失败，按钮留在页面上
    await page.click('#downloadAllBtn');
    await expect(page.locator('#logArea')).toContainText('下载结束', { timeout: 20_000 });
    await expect(page.locator('#retryFailedBtn')).toBeVisible();
    expect(await logText(page)).toContain('失败 1');
    expect(await filesOnDisk()).toEqual(EXPECTED_FILES.filter(f => !f.includes('_103_')));

    // 上游恢复后只重试失败的那一个（等第二轮汇总行出现再断言磁盘）
    failingIds = new Set();
    pbsCalls = 0;
    await page.click('#retryFailedBtn');
    await expect(page.locator('#logArea')).toContainText('新保存 1，已存在跳过 0，失败 0', { timeout: 20_000 });
    await expect(page.locator('#retryFailedBtn')).toBeHidden();
    expect(pbsCalls).toBe(1);
    expect(await filesOnDisk()).toEqual(EXPECTED_FILES);
    expect((await filesOnDisk()).some(f => f.endsWith('.part'))).toBe(false);

    // 再点全部下载：全部已保存，直接提示，不发请求
    pbsCalls = 0;
    await page.click('#downloadAllBtn');
    await expect(page.locator('.toast')).toContainText('已全部保存');
    expect(pbsCalls).toBe(0);

    // 换浏览器 / 清缓存后：从本机目录认出已下载文件
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.fill('#cookieInput', 'auth_token=tok; ct0=csrf1');
    await page.fill('#usernameInput', 'testuser');
    await page.click('#fetchBtn');
    await expect(page.locator('#logArea')).toContainText('本机目录里已有 6 个文件', { timeout: 15_000 });
    pbsCalls = 0;
    await page.click('#downloadAllBtn');
    await expect(page.locator('.toast')).toContainText('已全部保存');
    expect(pbsCalls).toBe(0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(downloadDir, { recursive: true, force: true });
  }
});
