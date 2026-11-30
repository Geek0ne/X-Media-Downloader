# 开发者文档

本文档面向想参与开发或二次开发的开发者。项目定位：**零框架、零构建、零运行时依赖**。
页面是纯静态单文件应用；本机模式由 `lib/server.mjs`（只用 Node 内置模块）提供。

## 目录结构

```
X-Media-Downloader/
├── index.html          # 全部 UI + 业务逻辑（单文件应用）
├── lib/
│   ├── utils.js        # 纯函数工具库（浏览器 / Node 双环境）
│   ├── downloader.mjs  # 媒体落盘：Range 续传、分片校验、退避重试（Node）
│   └── server.mjs      # 本机启动器：静态托管 + GraphQL 代理 + 落盘 API（Node，`npm start`）
├── tests/
│   ├── utils.test.js       # vitest 单元测试（跑 lib/utils.js）
│   ├── downloader.test.js  # 落盘与续传单测（临时目录 + mock fetch）
│   ├── server.test.js      # 启动器单测（真实 HTTP 请求打到临时端口）
│   └── e2e/
│       ├── app.spec.js # Playwright E2E（mock 全部 X 接口，不碰真实网络；含本机模式全链路）
│       ├── server.mjs  # E2E 用的极简静态服务器
│       └── playwright.config.js
├── sw.js               # Service Worker（PWA 缓存）
├── manifest.json       # PWA 清单
├── docs/
│   ├── API.md          # X GraphQL 接口说明 + 本机启动器接口
│   └── DEVELOPMENT.md  # 本文档
└── .github/workflows/test.yml   # CI：单测 + E2E
```

## 开发环境

需要 Node.js ≥ 18。

```bash
git clone https://github.com/Geek0ne/X-Media-Downloader.git
cd X-Media-Downloader

# 本机模式（推荐）：自动打开浏览器，文件落盘到 downloads/
npm start                        # 可加 --port 9000 --dir <目录> --no-open

# 只调静态页面（任选其一）
python3 -m http.server 8000     # 方式 1
npx serve -p 8000 -s .          # 方式 2
```

浏览器打开对应地址即可调试。改代码后刷新即可，无构建步骤。
静态服务下页面是**静态模式**（`/api/health` 返回 404 即判定），下载退回 `<a download>`。

## 测试

### 单元测试（vitest）

```bash
cd tests
npm ci            # 首次
npm test          # 或 npm run test:watch 边改边测
```

- `lib/utils.js` 是纯函数集合，**不能**在里面引用 `window` / `document` / `fetch`。
  页面从 `window.XMD_Utils` 取用这些函数；页面里同名函数只做委托 +
  兜底（防止 `lib/utils.js` 加载失败白屏）。
- `lib/downloader.mjs` 通过注入 `fetchImpl` / `sleepImpl` 离线测试，文件写到 `os.tmpdir()` 临时目录。
- `lib/server.mjs` 的 `createLauncher()` 返回原生 `http.Server`，测试里 `listen(0)` 起临时端口、
  用 `node:http` 发真实请求（便于伪造 `Host` / `Origin` 头验证访问控制），上游用 `fetchImpl` mock。

**约定：新逻辑能写成纯函数的，一律进 `lib/utils.js` + 配套单测**，
页面内只留 DOM 编排。这是 v3.1 起的项目纪律——测试跑的必须就是线上跑的那份代码。

### E2E 测试（Playwright，黑盒跑完整页面）

```bash
cd tests/e2e
npm ci                    # 首次
npx playwright install chromium   # 首次，下载浏览器；或 PLAYWRIGHT_CHANNEL=chrome 用本机 Chrome
npm test
```

要点：

- **不访问真实网络**：`app.spec.js` 里用 `page.route()` 把
  `api.x.com/graphql/*`、`pbs.twimg.com`、jsDelivr CDN 全部 mock 掉，
  用例在任何环境（包括 CI）都可重复运行。
- mock 数据结构与线上响应同构（`timeline_v2` / `bookmark_timeline_v2` /
  `user.result.timeline.timeline` / 转发条目的 `TweetTimelineEntry`），这样路径提取逻辑回归是真实的。
- **本机模式用例**在测试进程里用 `createLauncher({ downloadDir: 临时目录, fetchImpl })` 起真实启动器，
  页面打 `127.0.0.1` 真实 HTTP：验证代理头、真实写盘、失败重试、不重复下载、换会话反查。
- 新功能请配套 E2E 用例：抓按钮 → 等 UI 状态 → 断言可见元素。
  用例里别 sleep，用 `expect(locator).toHaveText(...)` 等自动重试断言。
  注意异步按钮状态（如「重试失败项」在批次**开始**时就隐藏），要等汇总日志再断言磁盘。

### CI

`.github/workflows/test.yml` 有两个 job：`unit`（vitest）与
`e2e`（Playwright + Chromium），push / PR 到 master 触发。

## 架构

### 数据流

```
Cookie + 用户名
   → GraphQL UserByScreenName      拿 user_id
   → GraphQL UserMedia 分页         媒体页（账号自己发的），cursor 翻页，页间隔 1.5s
   → GraphQL UserTweets 分页（可选） 帖子页，补转发 / 引用推文的媒体；失败只告警
   → flattenTweets()                从 instructions 提取条目
   → mediaSources() / extractMedia() 展开转发、引用、可见性包装，提取最高清 URL
   → state.images / videos / gifs   渲染三 Tab + Lightbox
   → 下载
       本机模式：POST /api/download → downloader.mjs 流式写 .part → 校验后改名 → 回真实状态
       静态模式：<a download> 触发浏览器下载
```

两条时间线各自翻页，共用的防循环逻辑在 `fetchTimelinePass()`：游标重复即停、
按推文 id 去重、连续两页无新内容即停、增量模式遇旧推文即停。跨时间线的重复媒体由 `dedupeMedia()` 按 `mediaKey()` 合并。

### 本机启动器（lib/server.mjs）

`npm start` 启动，只监听 `127.0.0.1`，零依赖。页面通过 `GET /api/health` 识别本机模式（`launcherInfo` 非空），
所有 X 请求经 `apiFetch()` 路由到 `/api/gql` 代理，服务端补 `Cookie`、`x-csrf-token`（取 Cookie 里的 `ct0`）、
浏览器 UA；静态模式退回直连。

| 接口 | 要点 |
|------|------|
| `POST /api/gql` | 只放行 `https://api.x.com/graphql/<hash>/<OpName>`；透传状态码、body、限流头 |
| `POST /api/resolve-queries` | 抓 x.com 首页 → 找 `main/endpoints/api/bundle.*.js` → 正则 `queryId:"…",operationName:"…"`；页面 30 分钟内只调一次 |
| `POST /api/download` | 调 `downloadToDisk()`；校验失败映射 400，上游失败 500 |
| `GET /api/ls?user=` | 列出已落盘文件，页面据此把已存在的文件标成「已下载」 |

安全：`Host` 必须是 `127.0.0.1 / localhost / [::1]:端口`（防 DNS 重绑定）；`/api/*` 的 POST 必须带同源 `Origin`、
`Content-Type: application/json`（防其它网页驱动）；静态托管拒绝 `.git`、`node_modules`、`tests`、`downloads` 与目录穿越。

### 关键模块（index.html 内）

| 模块 | 职责 |
|------|------|
| `state` | 全局状态（单例对象，无框架） |
| `QUERIES` / `DEFAULT_QUERIES` | GraphQL query hash（含 `UserTweets`），可被用户在「高级设置」覆盖，本机模式自动刷新 |
| `gqlRequest(label, queryName, vars, opts)` | 通用请求助手：观测（Mon）、限流重试、错误分类；返回 `async (cursor) => data` |
| `apiFetch(url, cookie)` | 统一出口：本机模式走 `/api/gql` 代理并包成 Response 形状，静态模式直连 |
| `getUserId` / `getTimelinePage` / `fetchTimelinePass` / `fetchTimeline` | 抓取主链路：用户解析、单页请求、单条时间线翻页、双时间线编排 |
| `autoResolveQueries(cookie)` | 本机模式 hash 自愈；`startFetch` 抓取前调用，hash 失效时再调一次并重试 |
| `runDiskBatch(items)` / `retryFailedDownloads()` | 本机模式批量落盘：并发 2、真实进度、失败项可重试；`syncDownloadedFromDisk()` 反查磁盘 |
| `startBookmarkFetch` / `startFollowingFetch` | 书签 / 关注列表抓取 |
| `Mon` | 本地监控：环形缓冲存错误 + 请求耗时，`renderDiagnostics()` 负责展示 |
| `renderMedia` / `renderFollowing` / `renderComments` | 各 Tab 渲染 |

### X GraphQL 接口

见 [API.md](API.md)。query hash 会过期：本机模式自动从 X 前端解析；静态模式下用户可在「高级设置」粘贴新值。
内置快照更新方式：改 `DEFAULT_QUERIES` 并跑一遍 E2E。

### 纯函数库（lib/utils.js）

| 函数 | 用途 |
|------|------|
| `mediaSources(tweet)` | 一条时间线条目 → 多份媒体来源（本体 / 转发原推 / 引用推文），兼容 `TweetTimelineEntry` 与 `retweeted_status_result` 两种转发形态 |
| `extractMedia(tweets, { includeReposts })` | 推文 → 图片/视频/GIF 三列表；`includeReposts=false` 只要账号自己发的 |
| `getFilename(username, item)` | `用户名_推文id_多图序号_日期.真实扩展名`，避免多图互相覆盖 |
| `flattenTweets` / `flattenBookmarks` | 时间线 → 推文数组 |
| `extractFollowing` | Following 响应 → 用户数组（剔除 who-to-follow 推荐位） |
| `filterNewTweets(tweets, sinceId)` | 增量过滤（BigInt 比较推文 ID） |
| `toNotionCsv` / `toObsidianMarkdown` / `toFollowingCsv` | 三种导出格式 |
| `classifyApiError(label, status, data)` | 错误分类（接口变更 / Cookie 失效 / 限流），并打上 `isHashBroken` / `isAuthError` / `isRateLimited` 标记供页面决定是否重试 |
| `mediaKey` / `sinceKey` | 去重键 / since_id 存储键 |
| `ringPush(arr, item, max)` / `summarizeRequests(entries)` | 监控用的环形缓冲与汇总 |

### 落盘模块（lib/downloader.mjs）

`downloadToDisk({ url, username, filename, rootDir, fetchImpl, sleepImpl, maxRetries, timeoutMs })`：

- 只允许 `https://pbs.twimg.com` / `video.twimg.com`（`assertMediaUrl`，其它抛 `code=EINVAL`）
- 目标文件非空 → 直接 `skipped`；否则写 `<目标>.part`，请求带 `Range: bytes=<已有长度>-`
- 206 才追加，且校验 `Content-Range` 起点等于请求起点，否则丢弃 `.part` 重下；服务器忽略 Range 返回 200 时从头写
- 完整性：`Content-Range` 总长或 `Content-Length` 任一可得即比对，HTML 响应直接拒绝
- 408/429/5xx 与网络错误按 `Retry-After` / 二次退避重试；416 清空分片重下；完整后才 `rename` 成正式文件

## 新增一个抓取功能的步骤（以关注列表为例）

1. **调研接口**：从 x.com 网页抓包拿到 query hash、variables、features、
   响应结构（见 API.md 的调研方法）。
2. **纯函数进 lib**：写响应解析函数（如 `extractFollowing`）+
   cursor 提取函数，配单测（fixtures 直接抄抓包 JSON 的关键路径）。
3. **页面接入**：`gqlRequest(...)` 拿请求函数 → while 循环翻页 →
   存 `state` → `renderXxx()`。
4. **UI**：加按钮 / Tab / 空态，错误走 `classifyApiError` + `isHashBroken` 引导。
5. **测试**：单测（lib 层）+ E2E（mock 响应跑全流程）。
6. **文档**：README 需求清单勾选、API.md 接口表、版本号四处同步
   （package.json / index.html 页脚 / sw.js CACHE_VERSION / README 徽章）。

## 约定与红线

- **Cookie 安全**：Cookie 只进 `api.x.com`，任何新功能不得把 Cookie
  发往第三方；监控数据（Mon）只留页面内存。
- **请求间隔 ≥ 1.5s**：所有翻页循环必须保留 `setTimeout(r, 1500)`，
  这是对 X 风控的基本礼貌。
- **无框架**：不引入构建工具和框架；第三方库只允许 CDN 的 JSZip 这类
  单文件、无传递依赖的库。
- **错误文案**：报错要说清「是谁的问题」——hash 过期 / Cookie 失效 /
  被限流是三种不同的处理方式，别让用户白折腾。
