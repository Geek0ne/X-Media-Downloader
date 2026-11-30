# X GraphQL 接口文档

本工具使用的 X（Twitter）私有 GraphQL 接口说明。这些接口是 x.com 网页客户端
在用的**非公开接口**，没有官方文档，随时可能变更——所有接口的 query hash
都可以在「高级设置」里覆盖，不用改代码。

## 通用

- **Base URL**：`https://api.x.com/graphql/<queryId>/<OperationName>`
- **认证头**：
  - `authorization: Bearer <BEARER_TOKEN>`（公开的 web client 匿名 token，
    硬编码在 `index.html`）
  - `cookie: <完整的 x.com Cookie>`（需要包含 `auth_token`、`ct0`）
  - `x-twitter-active-user: yes`
  - `x-twitter-client-language: en`
- **查询参数**：`variables`（JSON）与 `features`（JSON）均需
  `encodeURIComponent` 后拼接。
- **错误形态**：X 改接口时往往仍返回 HTTP 200，但 body 带
  `errors` 数组（含 `persisted query not found` 等字样）。
  工具用 `classifyApiError` 把这种情况识别为「接口变更」而不是「Cookie 失效」。
- **限流**：429 / 503 时指数退避重试（2s → 8s → 18s）。
- **翻页**：所有时间线类接口的游标都在
  `instructions[].entries[]` 里 `entryType === 'TimelineTimelineCursor'`
  且 `cursorType === 'Bottom'` 的条目上，取其 `value` 作为下一页的
  `variables.cursor`。

## 接口一览

| 操作名 | 默认 queryId（内置快照） | 用途 | 响应根路径 |
|--------|--------------------------|------|------------|
| `UserByScreenName` | `GazOglcBvgLigl3ywt6b3x4Qb4OYxqKAhhD1AXgc40K0-7R3qA8iWA` | 用户名 → `rest_id` | `data.user.result` |
| `UserMedia` | `dexO_2tohK86JDudXXG3GRxZTrIuKtONB3vYJclbcQoO0JEhIiOtA1HUluB0dYyG` | 用户媒体时间线（账号自己发的） | `data.user.result.timeline_v2.timeline` |
| `UserTweets` | `V7H0Ap3_Hh2FyS75OCDO3Q` | 用户帖子时间线（含转发 / 引用，v3.4 用于补齐转发媒体） | `data.user.result.timeline_v2.timeline` |
| `Bookmarks` | `vvgIHIejOsbp0Dn5KytkZg` | 当前账号的书签 | `data.bookmark_timeline_v2.timeline` |
| `Following` | `9l9tzqLGQU9eutAJffqqMw` | 某账号的关注列表 | `data.user.result.timeline.timeline` |
| `TweetDetail` | `BoHLKeBvibdYDiJON7oqTg` | 推文详情 + 评论（评论抓取用） | `data.tweet_result.tweetResult.timeline` |

> queryId 快照更新于 2026-10。过期后可参照下节方法获取新值；**本机模式会自动从 X 前端 bundle 解析，无需手动处理**。

## 各接口细节

### UserByScreenName

```jsonc
// variables
{ "screen_name": "elonmusk", "withSafetyModeUserFields": true }
```

响应里取 `data.user.result.rest_id` 作为后续接口的 `userId`，
`legacy.screen_name` / `legacy.name` 用于展示。

### UserMedia

```jsonc
// variables
{
  "userId": "<rest_id>",
  "count": 40,
  "includePromotedContent": false,
  "withClientEventToken": false,
  "withBirdwatchNotes": false,
  "withVoice": true,
  "withV2Timeline": true,
  "cursor": "<可选，上一页的 Bottom cursor>"
}
```

条目在 `instructions[type=TimelineAddEntries].entries[]`，过滤
`content.entryType === 'TimelineTimelineItem'` 后取
`itemContent.tweet_results.result`（即推文对象）。媒体在
`legacy.extended_entities.media`。

### UserTweets

variables / features 与 `UserMedia` 相同（`userId`、`count`、`cursor`…），
响应结构也相同，区别在于这是「帖子」页时间线，**会包含转发与引用推文**。
转发在响应里有两种形态，`lib/utils.js` 的 `mediaSources()` 都要处理：

```jsonc
// 形态 A：时间线里的转发条目（常见）
{ "__typename": "TweetTimelineEntry",
  "tweet_results": { "result": { "rest_id": "<原推 id>", "legacy": { "extended_entities": { "media": [...] } } } } }

// 形态 B：外层是转发者推文，原推在 retweeted_status_result
{ "__typename": "Tweet", "rest_id": "<转发 id>",
  "legacy": { "id_str": "<转发 id>", "full_text": "RT @x: ...",
             "retweeted_status_result": { "result": { "rest_id": "<原推 id>", "legacy": { "extended_entities": { "media": [...] } } } } } }
```

引用推文的媒体在 `legacy.quoted_status_result.result.legacy.extended_entities.media`。
另外可见性限制的推文会被包成 `TweetWithVisibilityResults`（真正的推文在 `.tweet`），`unwrapTweet()` 负责剥掉。

工具默认在 `UserMedia` 之后再用 `UserTweets` 补抓一遍（页面上的「包含转发 / 引用推文」开关），
两条时间线里的重复媒体按 `mediaKey()` 去重。`UserTweets` 失败只告警，不影响 `UserMedia` 的结果。

### Bookmarks

```jsonc
// variables
{
  "count": 20,
  "includePromotedContent": false,
  "withClientEventToken": false,
  "withBirdwatchNotes": false,
  "withVoice": true,
  "withV2Timeline": true
}
// features 额外需要
{ "graphql_timeline_v2_bookmark_timeline": true }
```

响应结构：`data.bookmark_timeline_v2.timeline.instructions`（旧版为
`data.bookmark_timeline`，工具两个路径都兼容）。条目结构同 UserMedia。

注意：只能抓**当前 Cookie 账号自己**的书签，userId 无关。

### Following

```jsonc
// variables
{ "userId": "<rest_id>", "count": 20, "includePromotedContent": false }
```

响应结构：`data.user.result.timeline.timeline.instructions`（注意**没有
`_v2`**，和 UserMedia 不同）。条目是 `itemContent.user_results.result`
而不是 `tweet_results`。用户对象在 `legacy` 下：
`screen_name` / `name` / `description` / `followers_count` /
`friends_count` / `profile_image_url_https`（把 `_normal` 换成
`_400x400` 可拿高清头像）。

X 会在列表里夹 `who-to-follow-*` 开头 entryId 的推荐模块，解析时按
entryId 前缀剔除。

### TweetDetail（评论抓取）

```jsonc
// variables
{
  "focalTweetId": "<tweet_id>",
  "withCommunity": true,
  "includePromotedContent": false,
  "withVoice": true
}
```

评论在 `data.tweet_result.tweetResult.timeline.instructions` 下，
结构与时间线相同。

## 如何获取新的 queryId（hash）

X 换 hash 后抓取会报「X 接口已变更」。`npm start` 本机模式会自动解析并重试；
静态模式需要手动取新值：

1. 浏览器登录 x.com，打开任意用户主页
2. F12 → Network 标签，筛选框输入接口名（如 `UserMedia`）
3. 点开请求，复制 URL 中 `graphql/<hash>/UserMedia` 中间的 hash 段
4. 粘贴进工具「高级设置」对应输入框，保存即可

自动解析的原理（`lib/server.mjs` 的 `resolveQueryIds()`）：带 Cookie 请求 `https://x.com/`，
从 HTML 里找出 `abs.twimg.com/responsive-web/client-web/{main,endpoints,api,bundle}.*.js`，
下载后用正则 `queryId:"([^"]+)",operationName:"(UserTweets|UserMedia|…)"` 提取。
X 若调整页面结构导致解析失败，退回手动方式。

调研新接口时，同样的抓包方法可以拿到完整 URL（含 variables / features），
把它响应里的关键路径抄进 mock fixtures（tests/e2e）即可做离线测试。
社区项目 [twscrape](https://github.com/vladkens/twscrape) 的 `api.py`
里也维护着各操作的 queryId，可交叉验证。

## 本机启动器接口（lib/server.mjs）

`npm start` 启动，只监听 `127.0.0.1`，零依赖。所有 `/api/*` 的 POST 必须带
`Content-Type: application/json` 与同源 `Origin`；`Host` 必须是本机地址。

| 接口 | 请求体 | 响应 | 说明 |
|------|--------|------|------|
| `GET /api/health` | – | `{ ok, version, downloadDir }` | 页面据此识别本机模式 |
| `POST /api/gql` | `{ url, cookie, bearer? }` | `{ status, body, rateLimit: { remaining, reset, retryAfter } }` | 只放行 `https://api.x.com/graphql/<hash>/<OpName>`；服务端补 `cookie`、`x-csrf-token`（取 `ct0`）、浏览器 UA、`x-twitter-auth-type` |
| `POST /api/resolve-queries` | `{ cookie, bearer? }` | `{ queries: { UserTweets: "...", ... } }` | 从 X 前端 bundle 解析最新 queryId |
| `POST /api/download` | `{ url, username, filename }` | `{ status: "done" \| "skipped", file, bytes }` | 只允许 `pbs.twimg.com` / `video.twimg.com`；校验失败 400，上游失败 500；客户端断开即中止上游请求 |
| `GET /api/ls?user=<name>` | – | `{ files: [{ name, size }] }` | 该账号目录下已落盘的正式文件（不含 `.part`） |

错误统一返回 `{ error: "<信息>" }`。

## 隐私与合规

- Cookie 只发送给 `api.x.com`（静态模式）或本机启动器再转发给 `api.x.com`（本机模式），不经过任何第三方服务器
- 本工具不存储、不上传抓取结果；下载的媒体只写入本机 `downloads/<用户名>/`（已 `.gitignore`）
- 这些是 X 的私有接口，调用它不受官方支持；请控制请求频率（工具内置
  页间隔 1.5s），仅用于个人备份
