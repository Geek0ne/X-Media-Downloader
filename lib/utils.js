// X Media Downloader · 纯函数工具库
// 这些函数没有 DOM/fetch 依赖，可以在 Node.js 中测试

const Utils = {
  // 清理文件名（移除非法字符）
  sanitizeFilename(name) {
    return String(name).replace(/[^\w\-_.]/g, '_').slice(0, 200);
  },

  // 生成下载文件名
  getFilename(username, item) {
    let ext = item.type === 'gif' || item.type === 'video' ? 'mp4' : 'jpg';
    if (item.type === 'image' && item.url) {
      try {
        const match = new URL(item.url).pathname.match(/\.([A-Za-z0-9]{3,4})$/);
        if (match) ext = match[1].toLowerCase();
      } catch {}
    }
    const date = (item.createdAt || '').replace(/[^\w]/g, '_').slice(0, 10);
    const mediaIndex = Math.max(1, Number(item.mediaIndex) || 1);
    return this.sanitizeFilename(
      `${username}_${item.tweetId || 'unknown'}_${mediaIndex}_${date}.${ext}`
    );
  },

  // 格式化日期
  formatDate(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    } catch {
      return '';
    }
  },

  // 格式化视频时长
  formatDuration(seconds) {
    if (!seconds || seconds <= 0) return '';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  },

  // HTML 转义
  escapeHtml(s) {
    if (s == null) return '';
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  },

  // 解析用户名（移除 @，去空白）
  parseUsernames(input) {
    if (!input) return [];
    return String(input).split(/[\s,;]+/)
      .map(u => u.trim().replace(/^@/, ''))
      .filter(Boolean);
  },

  // JSONL 序列化
  toJsonl(arr) {
    return arr.map(item => JSON.stringify(item)).join('\n');
  },

  // X 的 TweetWithVisibilityResults 会把真正的推文再包一层 tweet。
  unwrapTweet(tweet) {
    let current = tweet;
    for (let depth = 0; depth < 4 && current?.tweet && !current?.legacy; depth++) {
      current = current.tweet;
    }
    return current;
  },

  // 一条时间线条目里可能带多份媒体：本体、转发原推、引用推文。
  // 转发有两种形态：TweetTimelineEntry（时间线常见）和 legacy.retweeted_status_result。
  mediaSources(raw) {
    const sources = [];
    if (!raw || typeof raw !== 'object') return sources;
    let outer = null;
    let original = null;
    let isRetweet = false;

    if (raw.__typename === 'TweetTimelineEntry') {
      original = this.unwrapTweet(raw.tweet_results?.result);
      isRetweet = true;
    } else {
      outer = this.unwrapTweet(raw);
      original = outer;
      const nested = outer?.legacy?.retweeted_status_result?.result
        || outer?.retweeted_status_result?.result;
      if (nested) {
        original = this.unwrapTweet(nested);
        isRetweet = true;
      }
    }
    sources.push({ outer, original, isRetweet, isQuote: false });

    const quoted = original?.legacy?.quoted_status_result?.result
      || original?.quoted_status_result?.result;
    if (quoted?.legacy?.extended_entities?.media?.length) {
      sources.push({ outer, original: this.unwrapTweet(quoted), isRetweet: false, isQuote: true });
    }
    return sources;
  },

  // 兼容旧调用
  resolveMediaTweet(tweet) {
    return this.mediaSources(tweet)[0] || { outer: null, original: null, isRetweet: false };
  },

  imageUrl(url, size) {
    if (!url) return '';
    try {
      const parsed = new URL(url);
      parsed.searchParams.set('name', size);
      return parsed.toString();
    } catch {
      return `${url}${String(url).includes('?') ? '&' : '?'}name=${size}`;
    }
  },

  // 提取媒体（原创、转发原推、引用推文、多图、视频与 GIF）
  // includeReposts=false 时跳过转发与引用，只要账号自己发的
  extractMedia(tweets, { includeReposts = true } = {}) {
    const images = [];
    const videos = [];
    const gifs = [];
    if (!Array.isArray(tweets)) return { images, videos, gifs };

    for (const tweet of tweets) {
      for (const { outer, original, isRetweet, isQuote } of this.mediaSources(tweet)) {
        if ((isRetweet || isQuote) && !includeReposts) continue;
        const legacy = original?.legacy;
        if (!legacy) continue;

        const tweetId = legacy.id_str || original.rest_id;
        const outerLegacy = outer?.legacy || {};
        const repostId = outerLegacy.id_str || outer?.rest_id;
        const createdAt = legacy.created_at;
        const noteText = original?.note_tweet?.note_tweet_results?.result?.text;
        const fullText = (noteText || legacy.full_text || '')
          .replace(/https:\/\/t\.co\/\w+/g, '')
          .trim();

        const extMedia = legacy.extended_entities?.media || [];
        for (const [index, m] of extMedia.entries()) {
          if (m.ext_media_availability?.status === 'Unavailable') continue;
          const baseItem = {
            tweetId,
            tweetUrl: `https://x.com/i/status/${tweetId}`,
            createdAt,
            text: fullText.slice(0, 200),
            timestamp: createdAt ? new Date(createdAt).getTime() : 0,
            mediaIndex: index + 1,
            mediaId: m.id_str || m.media_key || '',
            isRetweet,
            isQuote,
            repostId: isRetweet ? repostId : undefined,
            repostUrl: isRetweet && repostId && repostId !== tweetId
              ? `https://x.com/i/status/${repostId}` : undefined,
            author: original?.core?.user_results?.result?.legacy?.screen_name
              || original?.user?.results?.result?.legacy?.screen_name,
          };
          if (!baseItem.tweetId) continue;

          if (m.type === 'photo' && m.media_url_https) {
            images.push({
              ...baseItem,
              type: 'image',
              url: this.imageUrl(m.media_url_https, 'orig'),
              preview: this.imageUrl(m.media_url_https, 'small'),
              width: m.original_info?.width,
              height: m.original_info?.height,
            });
            continue;
          }

          if (m.type === 'video' || m.type === 'animated_gif') {
            const mp4Variants = (m.video_info?.variants || [])
              .filter(v => v.content_type === 'video/mp4' && v.url)
              .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
            if (!mp4Variants.length) continue;
            const best = mp4Variants[0];
            const target = m.type === 'video' ? videos : gifs;
            target.push({
              ...baseItem,
              type: m.type === 'video' ? 'video' : 'gif',
              url: best.url,
              preview: m.media_url_https,
              bitrate: best.bitrate,
              duration: m.video_info?.duration_millis ? m.video_info.duration_millis / 1000 : 0,
            });
          }
        }
      }
    }
    return { images, videos, gifs };
  },

  timelineInstructions(timeline) {
    return timeline?.data?.user?.result?.timeline_v2?.timeline?.instructions
      || timeline?.data?.user?.result?.timeline?.timeline?.instructions
      || timeline?.data?.bookmark_timeline_v2?.timeline?.instructions
      || timeline?.data?.bookmark_timeline?.timeline?.instructions
      || [];
  },

  timelineEntries(timeline) {
    const entries = [];
    for (const inst of this.timelineInstructions(timeline)) {
      if (Array.isArray(inst.entries)) entries.push(...inst.entries);
      if (inst.entry) entries.push(inst.entry);
    }
    return entries;
  },

  // 从时间线扁平化，兼容普通条目、会话 Module、Pin/ReplaceEntry。
  flattenTweets(timeline) {
    const tweets = [];
    const pushItem = (content) => {
      const result = content?.itemContent?.tweet_results?.result;
      if (result) tweets.push(result);
    };
    for (const entry of this.timelineEntries(timeline)) {
      const content = entry?.content;
      if (content?.entryType === 'TimelineTimelineItem') {
        pushItem(content);
      } else if (content?.entryType === 'TimelineTimelineModule') {
        for (const item of content.items || []) {
          pushItem(item?.item?.itemContent ? item.item : item);
        }
      }
    }
    return tweets;
  },

  // 提取下一批 cursor；ReplaceEntry 也可能替换底部游标。
  getNextCursor(timeline) {
    for (const entry of this.timelineEntries(timeline)) {
      const content = entry?.content;
      if (content?.entryType === 'TimelineTimelineCursor' &&
          content.cursorType === 'Bottom') {
        return content.value || content.cursor?.value || null;
      }
    }
    return null;
  },

  // 提取评论
  extractComments(timeline) {
    const comments = [];
    const instructions = timeline?.data?.tweet_result?.tweetResult?.timeline?.instructions || [];
    for (const inst of instructions) {
      if (inst.type === 'TimelineAddEntries') {
        for (const entry of inst.entries || []) {
          const content = entry.content;
          if (content?.entryType === 'TimelineTimelineItem') {
            const tweet = content.itemContent?.tweet_results?.result;
            if (!tweet) continue;
            const legacy = tweet.legacy || {};
            const user = tweet.core?.user_results?.result?.legacy;
            comments.push({
              id: legacy.id_str,
              author: user?.screen_name || 'unknown',
              authorName: user?.name || '',
              text: (legacy.full_text || '').replace(/https:\/\/t\.co\/\w+/g, '').trim(),
              likes: legacy.favorite_count || 0,
              retweets: legacy.retweet_count || 0,
              createdAt: legacy.created_at,
              timestamp: legacy.created_at ? new Date(legacy.created_at).getTime() : 0,
            });
          }
        }
      }
    }
    return comments;
  },

  // 防抖
  debounce(fn, delay) {
    let timer;
    return function(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  },

  // 筛选媒体
  filterMedia(items, options) {
    const { keyword, dateFrom, dateTo } = options;
    return items.filter(item => {
      if (keyword) {
        const kw = keyword.toLowerCase();
        if (!item.text?.toLowerCase().includes(kw) && !item.tweetId?.includes(kw)) {
          return false;
        }
      }
      if (dateFrom) {
        const fromTs = new Date(dateFrom).getTime();
        if ((item.timestamp || 0) < fromTs) return false;
      }
      if (dateTo) {
        const toTs = new Date(dateTo).getTime() + 86400000;
        if ((item.timestamp || 0) > toTs) return false;
      }
      return true;
    });
  },
// 增量过滤：从一批推文里挑出比 sinceId 新的，遇到旧的就知道到头了。
  // 这段以前内联在两套抓取循环里（改一处忘另一边，出过 since_id 串号的 bug），
  // 抽成纯函数才能被测。
  filterNewTweets(tweets, sinceId) {
    const arr = Array.isArray(tweets) ? tweets : [];
    if (!sinceId) return { fresh: arr, maxId: null, hitOld: false };

    const fresh = [];
    let maxId = null;
    let hitOld = false;
    for (const t of arr) {
      const id = t?.legacy?.id_str || t?.rest_id;
      if (id && BigInt(id) > BigInt(sinceId)) {
        fresh.push(t);
        if (!maxId || BigInt(id) > BigInt(maxId)) maxId = id;
      } else {
        hitOld = true;
        break;
      }
    }
    return { fresh, maxId, hitOld };
  },

  // 取一批推文里的最大 ID（用于全量模式下记录 since_id）
  maxTweetId(tweets) {
    const arr = Array.isArray(tweets) ? tweets : [];
    let max = null;
    for (const t of arr) {
      const id = t?.legacy?.id_str || t?.rest_id;
      if (id && (!max || BigInt(id) > BigInt(max))) max = id;
    }
    return max;
  },

  // 导出成 CSV。列名故意用中文，Notion 导入时会直接拿来做表头属性。
  toNotionCsv(tweets, username) {
    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['发布日期', '推文链接', '推文 ID', '正文', '点赞', '转发', '回复', '用户名', '来源']];
    for (const t of tweets) {
      const l = t?.legacy || {};
      const id = l.id_str || t?.rest_id || '';
      const created = l.created_at ? new Date(l.created_at) : null;
      const iso = created && !isNaN(created.getTime())
        ? created.toISOString().slice(0, 10) : '';
      const text = (l.full_text || '').replace(/https:\/\/t\.co\/\w+/g, '').trim();
      rows.push([
        iso,
        id ? `https://x.com/i/status/${id}` : '',
        id,
        text,
        l.favorite_count ?? '',
        l.retweet_count ?? '',
        l.reply_count ?? '',
        username || l.user?.screen_name || '',
        'X',
      ]);
    }
    // BOM：没有它 Excel / 部分导入器会把中文认成乱码
    return '﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n');
  },

  // 关注列表导出成 CSV。表头用中文，Excel / Notion 导入后可直接当属性名。
  toFollowingCsv(users) {
    const esc = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const rows = [['用户名', '昵称', '粉丝数', '关注数', '认证', '简介', '主页']];
    for (const u of (users || [])) {
      rows.push([
        u?.username || '',
        u?.name || '',
        u?.followers ?? '',
        u?.following ?? '',
        u?.verified ? '是' : '否',
        u?.bio || '',
        u?.url || (u?.username ? `https://x.com/${u.username}` : ''),
      ]);
    }
    // BOM：没有它 Excel / 部分导入器会把中文认成乱码
    return '﻿' + rows.map(r => r.map(esc).join(',')).join('\r\n');
  },

  // 导出成 Obsidian 笔记：YAML frontmatter + 按日期分组的推文。
  toObsidianMarkdown(tweets, media, username) {
    const mediaByTweet = {};
    for (const m of (media || [])) {
      (mediaByTweet[m.tweetId] = mediaByTweet[m.tweetId] || []).push(m);
    }
    const groups = new Map();
    for (const t of tweets) {
      const l = t?.legacy || {};
      const id = l.id_str || t?.rest_id || '';
      const d = l.created_at ? new Date(l.created_at) : null;
      const key = d && !isNaN(d.getTime())
        ? d.toISOString().slice(0, 10) : '未知日期';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ id, l });
    }
    const days = [...groups.keys()].sort().reverse();
    const total = tweets.length;
    const lines = [
      '---',
      `source: "X (@${username})"`,
      `username: ${username}`,
      `exported: ${new Date().toISOString().slice(0, 10)}`,
      `tweets: ${total}`,
      `media: ${(media || []).length}`,
      'tags:',
      '  - x-archive',
      '---',
      '',
      `# @${username} 的推文存档`,
      '',
    ];
    for (const day of days) {
      lines.push(`## ${day}`, '');
      for (const { id, l } of groups.get(day)) {
        const text = (l.full_text || '').replace(/https:\/\/t\.co\/\w+/g, '').trim();
        lines.push(`### [${id}](https://x.com/i/status/${id})`, '');
        if (text) lines.push(text, '');
        const stats = [];
        if (l.favorite_count) stats.push(`♥ ${l.favorite_count}`);
        if (l.retweet_count) stats.push(`🔁 ${l.retweet_count}`);
        if (stats.length) lines.push(stats.join('  ·  '), '');
        for (const m of mediaByTweet[id] || []) {
          lines.push(m.type === 'image' ? `![](${m.url})` : `![[${m.url}]]`);
        }
        if (mediaByTweet[id]?.length) lines.push('');
      }
    }
    return lines.join('\n');
  },

  // since_id 的存储键。按账号分开，否则换个账号就会拿上一个账号的
  // since_id 去过滤，把新账号的推文全滤掉。
  sinceKey(username) {
    return `sinceId_${String(username || '').trim().replace(/^@/, '')}`;
  },

  // 媒体去重键：同一张图的 ?name=orig 与 ?name=small 应视为同一个
  mediaKey(item) {
    if (!item) return '';
    if (item.mediaId) return `${item.type || ''}::id:${item.mediaId}`;
    return (item.type || '') + '::' + String(item.url || '').split('?')[0];
  },

  // ———— 书签（Bookmarks）————
  // 书签时间线的推文挂在 data.bookmark_timeline_v2.timeline 下，
  // 与用户媒体时间线（data.user.result.timeline_v2）路径不同，条目结构相同。
  flattenBookmarks(timeline) {
    return this.flattenTweets(timeline);
  },

  getBookmarksCursor(timeline) {
    return this.getNextCursor(timeline);
  },

  // ———— 关注列表（Following）————
  // Following 响应的条目是 user_results 而不是 tweet_results，
  // 时间线路径是 data.user.result.timeline.timeline（没有 _v2）。
  extractFollowing(timeline) {
    const users = [];
    const instructions = timeline?.data?.user?.result?.timeline?.timeline?.instructions || [];
    for (const inst of instructions) {
      if (inst.type === 'TimelineAddEntries') {
        for (const entry of inst.entries || []) {
          const content = entry.content;
          if (content?.entryType !== 'TimelineTimelineItem') continue;
          // X 会在关注列表里夹带推荐模块，按 entryId 前缀剔除
          if (typeof entry.entryId === 'string' &&
              entry.entryId.startsWith('who-to-follow')) continue;
          const user = content.itemContent?.user_results?.result;
          if (!user?.legacy) continue;
          users.push({
            id: user.rest_id,
            username: user.legacy.screen_name,
            name: user.legacy.name || '',
            bio: user.legacy.description || '',
            avatar: (user.legacy.profile_image_url_https || '').replace('_normal', '_400x400'),
            followers: user.legacy.followers_count || 0,
            following: user.legacy.friends_count || 0,
            verified: !!user.is_blue_verified,
            url: `https://x.com/${user.legacy.screen_name}`,
          });
        }
      }
    }
    return users;
  },

  getFollowingCursor(timeline) {
    const instructions = timeline?.data?.user?.result?.timeline?.timeline?.instructions || [];
    for (const inst of instructions) {
      if (inst.type === 'TimelineAddEntries') {
        for (const entry of inst.entries || []) {
          if (entry.content?.entryType === 'TimelineTimelineCursor' &&
              entry.content.cursorType === 'Bottom') {
            return entry.content.value;
          }
        }
      }
    }
    return null;
  },

  // ———— 本地监控 ————
  // 环形缓冲：超长后丢最旧的，返回原数组（原地修改，省内存）。
  ringPush(arr, item, max = 100) {
    const a = Array.isArray(arr) ? arr : (arr = []);
    a.push(item);
    while (a.length > max) a.shift();
    return a;
  },

  // 汇总 fetch 观测记录：总次数 / 失败数 / 平均延迟。
  // entries: [{ok: boolean, ms: number, ...}]
  summarizeRequests(entries) {
    const arr = Array.isArray(entries) ? entries : [];
    const total = arr.length;
    if (total === 0) return { total: 0, failed: 0, avgMs: 0, failRate: 0 };
    let failed = 0, sumMs = 0;
    for (const e of arr) {
      if (!e.ok) failed++;
      sumMs += Number(e.ms) || 0;
    }
    return {
      total,
      failed,
      avgMs: Math.round(sumMs / total),
      failRate: total ? failed / total : 0,
    };
  },

  // X 有时同时返回 errors 和可用 data；部分失败不应丢掉整页。
  hasUsableData(data) {
    const root = data?.data;
    if (!root || typeof root !== 'object') return false;
    return Object.values(root).some(v => v != null && (typeof v !== 'object' || Object.keys(v).length > 0));
  },

  // 优先服从 Retry-After / x-rate-limit-reset，否则使用有界的二次退避。
  retryDelay(headers, attempt, now = Date.now()) {
    const get = (name) => typeof headers?.get === 'function'
      ? headers.get(name)
      : headers?.[name] ?? headers?.[name.toLowerCase()];
    const retryAfter = get('retry-after');
    let delay = 0;
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (Number.isFinite(seconds)) delay = Math.max(0, seconds * 1000);
      else {
        const at = new Date(retryAfter).getTime();
        if (Number.isFinite(at)) delay = Math.max(0, at - now);
      }
    }
    if (!delay) {
      const reset = Number(get('x-rate-limit-reset'));
      if (Number.isFinite(reset) && reset > 0) delay = Math.max(0, reset * 1000 - now);
    }
    if (!delay) delay = Math.max(1, attempt) ** 2 * 2000;
    return Math.min(Math.max(delay, 1000), 15 * 60 * 1000);
  },

  // 把 API 失败归类，给出能区分故障原因的提示。
  // X 改了内部接口时 GraphQL 往往仍返回 200 但 body 带 errors，
  // 不区分的话所有情况都会被报成「Cookie 无效」，白折腾。
  classifyApiError(label, status, data) {
    const errs = Array.isArray(data?.errors) ? data.errors : [];
    const detail = errs.map(e => e?.message || '').filter(Boolean).join(' | ');
    const extName = errs.map(e => e?.extensions?.name || '').filter(Boolean).join(' | ');

    // HTTP 鉴权/限流优先；这些响应常同时带 errors，不能误判成 hash 失效。
    if (status === 401 || status === 403) {
      const err = new Error(`Cookie 无效或已过期（${label} ${status}）。请重新登录 X 并复制新的 Cookie。`);
      err.isAuthError = true;
      return err;
    }
    if (status === 429) {
      const err = new Error(`被 X 限流了（${label} 429）。请稍后继续，已有文件不会重复下载。`);
      err.isRateLimited = true;
      return err;
    }
    const hashBroken =
      /query\s*hash|could not parse|persisted query|persistedQuery/i.test(detail + ' ' + extName)
      || (status === 404 && !!detail)
      || (status === 200 && errs.length > 0 && data?.data === null)
      || (status === 200 && errs.length > 0 && data?.data === undefined);

    if (hashBroken) {
      const err = new Error(
        `X 接口已变更，工具需要更新（不是你的 Cookie 问题）。\n` +
        `      现象：${label} 返回 ${status}${detail ? ' / ' + detail : ''}\n` +
        `      原因：${label} 的 query hash 过期了。\n` +
        `      处理：用 npm start 的本机模式会自动更新；静态模式请展开「高级设置」粘新 hash。`
      );
      // 给 UI 一个信号，让它自动展开设置面板 / 触发自动解析，而不是干巴巴报错
      err.isHashBroken = true;
      return err;
    }
    if (status === 404) {
      const err = new Error(`接口地址不存在（${label} 404），多半也是 query hash 过期了。`);
      err.isHashBroken = true;
      return err;
    }
    if (detail) return new Error(`${label} ${status}：${detail}`);
    return new Error(`${label} 请求失败（${status}）。`);
  },
};

// 浏览器环境
if (typeof window !== 'undefined') {
  window.XMD_Utils = Utils;
}
// Node 环境（CommonJS）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Utils;
}
