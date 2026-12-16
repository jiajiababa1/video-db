/**
 * video-db Telegram 管理机器人 — Supabase Edge Functions 版 v1.6（功能扩充版）
 *
 * v1.6 新增（2026-12-17，用户：「感觉还是功能太少了」）：
 *   · 30 个命令 + 底部按钮 + 内联翻页按钮，全部只读库（仅 /recrawl /del 保留原有写操作）；
 *   · 列表不再一条条刷屏：一次查询缓存成会话，发一条带按钮的列表消息，⏮/⏭ 用 editMessageText 原地翻页；
 *   · 浏览：/latest /today /yesterday /top /search /author /authors /section /sections /random /lucky /pending /broken /untitled /count；
 *   · 取用：/video（发本体）/link（只给 .mp4 直链）/file（按文件发）/card（只发封面）/probe（探大小）/info（详情含分辨率、体积、票数）；
 *   · 运维：/status（getMe + getWebhookInfo + 缺哪个环境变量，绝不打印密钥）/stats（含近 7 天入库趋势）/about /help /cmds；
 *   · 安全：所有查询与发送路径统一过 SAFE_QS + isAdult()，排除 hsex 板块 / hx_ 前缀 / hsex.men、hdcdn.store 来源；
 *   · 修 /top：views 是 text 列，PostgREST 的 order=views.desc 是按字典序（"999" > "10000"），
 *     改成取候选集后按 parseViews() 数值排序，并明确说明统计窗口。
 *
 * v1.5 改动（2026-12-17，用户反馈“机器人发的不是视频，视频链接是以 .mp4 结尾的”）：
 *   1. 查询字段补上 mp4_url（原来只取 duration，mp4 直链藏在 duration 里才发得出，字段依赖很脆）；
 *      directMp4() 改成 mp4_url 优先、duration 兜底，并且只认路径以 .mp4 结尾的地址；
 *   2. 发不出文件时不再退回站内页面链接（monsnode.com/vXXX），而是给 .mp4 直链；
 *   3. 发送链路改为三级：URL 直发(≤5MB) → 自己下载后 multipart 上传 sendVideo(≤50MB) →
 *      同一份字节再试 sendDocument（Telegram 有时按视频校验编解码失败，当文件发能过）；
 *      旧代码是 URL 发失败且已知大小就直接放弃发链接，这是“只收到链接”的主因；
 *   4. 上传文件名用 <视频ID>.mp4，卡片文案里的链接也以 .mp4 结尾；
 *   5. HEAD 探测 5s、下载 20s 超时，避免 Edge Function 卡死；测试：node tools/test_telegram_mp4.mjs（36 项）。
 *
 * v1.4 改动（2026-12-08，用户要求）：
 *   - 卡片带上封面图（thumbnail_url）；能发视频的直接发视频，不用用户再点按钮
 *   - 发不了的（没 mp4 / 超 50MB）发带封面图的卡片，卡片下仍有 📥 发视频 / 👤 同作者
 * v1.3 改动：每条视频下加「👤 同作者」按钮；直接发文字就算搜索。
 *   - /start 发一个常驻底部按钮键盘：统计/最新/热门/随机/搜索/待重播/查视频/发视频/标记重爬/下架/菜单
 *   - 需要输入的（搜关键词、视频ID）点按钮后机器人追问一句，用户直接回文字就行（force_reply），不用加 /
 *   - 旧的 /指令还留着当备用，都能用
 * 本地 2GB 方案已取消（用户同日决定“算了”），继续走云端接口，发视频上限仍是 50MB。
 *
 * 部署：Supabase Dashboard → Edge Functions → 打开 telegram-bot → 粘贴本文件 → Deploy
 * 关键：部署时必须关掉 JWT 验证（Dashboard 里选 Verify JWT 关），否则 Telegram 发来的消息没有 JWT，会被 401 挡住。
 * Secrets 在 Dashboard → Edge Functions → Manage secrets 里填：
 *   BOT_TOKEN          Telegram @BotFather 给的 token
 *   ADMIN_ID           你的 Telegram 数字 ID（给 @userinfobot 发 /start 就能看到）
 *   SUPABASE_URL       https://fejspvbckgkbmfyoxiub.supabase.co
 *   SUPABASE_ANON_KEY  网站同款 anon key（浏览器公开密钥，防线是 RLS）
 *   SUPABASE_SERVICE_KEY（可选，只有删除/改库被 RLS 挡住时才填 service_role key，
 *                          填了也只放 Worker Secret 里，绝不写进代码/聊天）
 * Webhook 地址：https://fejspvbckgkbmfyoxiub.supabase.co/functions/v1/telegram-bot
 * 免费额度：每月 50 万次调用；注意免费项目 7 天没人用数据库会暂停，机器人常有人用就没事。
 *
 * 只认 ADMIN_ID 一个人，别人在群里 @ 它也不会理。
 * 读库走 anon key；删/重爬默认也走 anon，RLS 挡住就自动改走 service key（如果填了）。
 */

const FIELDS = "video_id,title,author,thumbnail_url,duration,mp4_url,source_page,source_section,views,created_at,has_mp4,needs_rescrape,playable,video_url";
const SITE = "https://jiajiababa1.github.io/video-db/"; // 站地址按仓库 Pages 为准，如不对改这里

// ---------- v1.6：底部按钮键盘（两屏，/menu 切换） ----------
const MENU_PAGE = {
  browse: {
    keyboard: [
      [{ text: "🎲 随机" }, { text: "🆕 最新" }, { text: "🔥 热门" }, { text: "📅 今日" }],
      [{ text: "🔍 搜索" }, { text: "👤 作者" }, { text: "🗂 板块" }, { text: "🧩 待补" }],
      [{ text: "📊 统计" }, { text: "🔁 待重爬" }, { text: "⚠️ 坏源" }, { text: "📦 全部命令" }],
      [{ text: "⬅️ 上一页" }, { text: "➡️ 下一页" }, { text: "ℹ️ 详情" }, { text: "📥 发视频" }],
      [{ text: "🔗 直链" }, { text: "🧾 状态" }, { text: "🏠 取用" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  },
  tools: {
    keyboard: [
      [{ text: "📥 发视频" }, { text: "🔗 直链" }, { text: "🧱 按文件" }, { text: "🖼 只看封面" }],
      [{ text: "📐 探大小" }, { text: "ℹ️ 查视频" }, { text: "🔢 数一下" }, { text: "🏠 浏览" }],
      [{ text: "📤 入库" }, { text: "📦 我传的" }, { text: "🪣 桶自检" }, { text: "🏠 浏览" }],
      [{ text: "🔁 标记重爬" }, { text: "🗑 下架" }, { text: "🧾 状态" }, { text: "📦 全部命令" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  },
};
function menuKeyboard(which) { return MENU_PAGE[which] || MENU_PAGE.browse; }
// 点按钮直接跑的（不用输入）
const LABELS = {
  "📊 统计": "/stats", "🆕 最新": "/latest", "🔥 热门": "/top", "🎲 随机": "/random",
  "🔁 待重爬": "/pending", "🏠 菜单": "/start", "🏠 浏览": "/menu browse", "🏠 取用": "/menu tools",
  "📦 全部命令": "/help", "📅 今日": "/today", "🗂 板块": "/sections",
  "⚠️ 坏源": "/broken", "🧩 待补": "/untitled", "🧾 状态": "/status",
  "⬅️ 上一页": "/prev", "➡️ 下一页": "/next",
  "📤 入库": "/save", "📦 我传的": "/mine", "🪣 桶自检": "/bucket",
};
// 点按钮后要追问一句、等用户回文字的
const INPUT_LABELS = {
  "🔍 搜索": "search", "ℹ️ 查视频": "info", "ℹ️ 详情": "info", "📥 发视频": "video",
  "🔁 标记重爬": "recrawl", "🗑 下架": "del", "🔗 直链": "link", "🧱 按文件": "file",
  "🖼 只看封面": "card", "📐 探大小": "probe", "🔢 数一下": "count", "👤 作者": "author",
  "📤 入库": "save", "📤 我要传": "save",
};
const PROMPTS = {
  search: "🔍 发送关键词（标题或作者，全库搜）",
  info: "ℹ️ 发送视频ID，我看它的详情",
  video: "📥 发送视频ID，我把原视频发给你",
  link: "🔗 发送视频ID，我只给 .mp4 直链（不下载、最省流量）",
  file: "🧱 发送视频ID，我按文件（sendDocument）发，绕开视频格式校验",
  card: "🖼 发送视频ID，我只发封面卡片，不发视频本体",
  probe: "📐 发送视频ID，我只探测它的大小/类型，不发东西",
  count: "🔢 发送关键词，我数数命多少条",
  save: "📤 把要入库的东西直接发我，三种都认：\n· 视频文件（直接发或转发，≤20MB）\n· t.me 消息链接（t.me/xxx/123 或 t.me/c/1524782572/22096）\n· .mp4 直链（≤40MB）",
  author: "👤 发送作者名（精确匹配），我看这个人的视频",
  recrawl: "🔁 发送要标记重爬的视频ID",
  del: "🗑 发送要下架的视频ID",
};
async function askInput(env, chatId, kind) {
  return send(env, chatId, PROMPTS[kind] + "（不用加 /，直接发文字就行；发错了点 🏠 浏览 回到菜单）", {
    reply_markup: {
      force_reply: true,
      input_field_placeholder: kind === "search" || kind === "count" ? "比如：猫" : (kind === "author" ? "比如：作者名" : "比如：视频ID"),
    },
  });
}

function sbHeaders(env, useService) {
  const key = useService && env.SUPABASE_SERVICE_KEY ? env.SUPABASE_SERVICE_KEY : env.SUPABASE_ANON_KEY;
  return { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" };
}

async function sbGet(env, query) {
  const r = await fetch(env.SUPABASE_URL + "/rest/v1/videos?" + query, { headers: sbHeaders(env, false) });
  if (!r.ok) throw new Error("Supabase " + r.status);
  return r.json();
}

async function sbRpc(env, fn, body) {
  const r = await fetch(env.SUPABASE_URL + "/rest/v1/rpc/" + fn, {
    method: "POST", headers: sbHeaders(env, false), body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("RPC " + fn + " " + r.status);
  return r.json();
}

async function sbCount(env, filter, planned = false) {
  // 大表（20 万行）精确计数会 57014 超时，站里 v3.0.2 早就改成 count=planned；
  // 总量用 planned（估算，够用），待重爬/今日这种小切片才用 exact。
  // 实测：planned 总量 202285（约 1.1 秒），exact 总量 202583，pending exact 5596。
  const r = await fetch(env.SUPABASE_URL + "/rest/v1/videos?select=video_id&limit=1" + (filter ? "&" + filter : ""), {
    headers: { ...sbHeaders(env, false), Prefer: planned ? "count=planned" : "count=exact" },
  });
  if (!r.ok) return null; // 大表全量 count 经常 500 超时，返回 null 让调用方显示“查不出”而不是报错
  const range = r.headers.get("content-range") || "";
  const m = range.match(/\/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

async function sbPatch(env, videoId, body) {
  for (const useService of [false, true]) {
    if (useService && !env.SUPABASE_SERVICE_KEY) continue;
    const r = await fetch(env.SUPABASE_URL + "/rest/v1/videos?video_id=eq." + encodeURIComponent(videoId), {
      method: "PATCH", headers: sbHeaders(env, useService), body: JSON.stringify(body),
    });
    if (r.ok) return { ok: true, via: useService ? "service" : "anon" };
    if (r.status !== 401 && r.status !== 403) return { ok: false, status: r.status };
    // 401/403 说明 anon 被 RLS 挡了，下一轮试 service key
  }
  return { ok: false, status: 403 };
}

// ================= v1.6：转发入库（站主发的视频 / t.me 链接 / mp4 直链 → 进库）=================
// 三种入口最后汇到同一条流水线：拿到 mp4 字节 → 传 Storage 桶 → 插 public.videos 一行。
//   1) 直接把视频（或转发来的视频消息）发给机器人；
//   2) 发 t.me 消息链接（公开 @name/123；私有 t.me/c/1524782572/22096）；
//   3) 发 .mp4 直链（/import 或直接发链接）。
// 关于 2：Bot API 没有“按链接读任意消息”的接口，机器人只能在自己有权限的会话里操作。
// 这里用 forwardMessage 把那条消息转到站主会话，从返回的 Message 里取 file_id —— 这是
// 机器人合法拿到频道文件的唯一姿势；机器人不在频道里就会 400/403，我们如实回话并给方案。
const BUCKET = "uploads";                 // Supabase Storage 桶名（需要公开读）
const TG_FILE_MAX = 20 * 1024 * 1024;     // Bot API getFile 的硬上限 20MB
const LINK_IMPORT_MAX = 40 * 1024 * 1024; // 直链入库自限（Edge 内存 + Storage 单文件 50MB）

function scrub(env, x) {
  let str = String(x == null ? "" : x);
  if (env && env.BOT_TOKEN) str = str.split(env.BOT_TOKEN).join("***");
  return str.replace(/file\/bot[^/\s"']+/g, "file/bot***").slice(0, 300);
}
function sbWrite(env) { return !!env.SUPABASE_SERVICE_KEY; }
function storageHeaders(env) {
  const key = env.SUPABASE_SERVICE_KEY || env.SUPABASE_ANON_KEY;
  return { apikey: key, Authorization: "Bearer " + key };
}
function publicUrl(env, path) { return env.SUPABASE_URL + "/storage/v1/object/public/" + BUCKET + "/" + path; }
function fmtDur(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
}
async function sha1_12(str) {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}
// 消息里可入库的视频：视频消息、以及按文件发来的 mp4
function pickVideoFile(msg) {
  if (!msg) return null;
  if (msg.video) return { file_id: msg.video.file_id, file_unique_id: msg.video.file_unique_id, file_size: msg.video.file_size, duration: msg.video.duration, caption: msg.caption || "", thumb: msg.video.thumbnail, kind: "video" };
  const doc = msg.document;
  if (doc && (/\.mp4$/i.test(String(doc.file_name || "")) || /mp4|video/i.test(String(doc.mime_type || "")))) {
    return { file_id: doc.file_id, file_unique_id: doc.file_unique_id, file_size: doc.file_size, duration: doc.duration, caption: msg.caption || "", fileName: String(doc.file_name || ""), kind: "document" };
  }
  return null;
}
// t.me 链接解析：/c/ 是私有频道（内部 id 补 -100），话题/bubble 取最后一个号；用户名形式取第一个号
function parseTmeLink(text) {
  const m = String(text || "").match(/https?:\/\/(?:t|telegram)\.me\/([^\s"'<>()]+)/i);
  if (!m) return null;
  const link = m[0];
  const parts = m[1].split(/[?#]/)[0].split("/").filter(Boolean);
  if (parts[0] === "s" && parts.length > 1) parts.shift(); // t.me/s/<频道>/<消息> 是预览页，等价于普通链接
  if (String(parts[0] || "").startsWith("+") || parts[0] === "joinchat" || parts[0] === "addlist") {
    return { bad: "这是加群/邀请链接，指不到具体某条消息。要带消息号：https://t.me/c/1524782572/22096" };
  }
  const nums = parts.filter((x) => /^\d+$/.test(x));
  if (parts[0] === "c") {
    if (nums.length < 2) return { bad: "私有频道链接少了消息号，正确形式：https://t.me/c/1524782572/22096" };
    const messageId = Number(nums[nums.length - 1]);
    if (!messageId) return { bad: "消息号不对" };
    return { chatId: "-100" + nums[0], messageId, kind: "private", link };
  }
  if (!/^[A-Za-z][A-Za-z0-9_]{3,}$/.test(parts[0] || "")) return { bad: "认不出这个 t.me 链接（用户名太短，或不是消息链接）" };
  if (!nums.length) return { bad: "这个链接没有消息号，指不到具体某条视频" };
  return { chatId: "@" + parts[0], messageId: Number(nums[0]), kind: "public", link };
}
function isMp4Link(text) {
  const m = String(text || "").match(/https?:\/\/\S+/i);
  return m && isMp4Url(m[0]) ? m[0] : null;
}
function chatLabel(chatId) { return String(chatId).startsWith("-100") ? "私有频道 " + String(chatId).slice(4) : String(chatId); }

async function sbVideoExists(env, videoId) {
  const rows = await sbGet(env, `select=video_id,mp4_url,playable&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  return rows[0] || null;
}
async function sbFindByUrl(env, mp4) {
  const rows = await sbGet(env, `select=video_id&mp4_url=eq.${encodeURIComponent(mp4)}&limit=1`);
  return rows[0] || null;
}
async function sbInsertVideo(env, row) {
  // public.videos 的 RLS 只放行了 SELECT，写必须用 service_role，所以 service 优先。
  for (const useService of [true, false]) {
    if (useService && !sbWrite(env)) continue;
    let r;
    try {
      r = await fetch(env.SUPABASE_URL + "/rest/v1/videos", {
        method: "POST", headers: { ...sbHeaders(env, useService), Prefer: "return=representation" },
        body: JSON.stringify(row),
      });
    } catch (e) { return { ok: false, status: 0, detail: scrub(env, e && e.message) }; }
    if (r.ok) { const j = await r.json().catch(() => []); return { ok: true, via: useService ? "service" : "anon", pk: j && j[0] ? j[0].id : null }; }
    if (r.status === 409) return { ok: false, dup: true, status: 409 };
    if (r.status !== 401 && r.status !== 403) return { ok: false, status: r.status, detail: scrub(env, await r.text().catch(() => "")) };
  }
  return { ok: false, status: 403, detail: sbWrite(env) ? "service key 也没写权限（看 RLS/列权限）" : "没配 service_role 密钥，anon 写不了（RLS 只放了 SELECT）" };
}
async function uploadToBucket(env, path, bytes, mime) {
  try {
    const r = await fetch(env.SUPABASE_URL + "/storage/v1/object/" + BUCKET + "/" + path, {
      method: "POST",
      headers: { ...storageHeaders(env), "Content-Type": mime, "x-upsert": "false", "Cache-Control": "3600" },
      body: bytes,
    });
    if (!r.ok) return { err: "Storage HTTP " + r.status + " " + scrub(env, await r.text().catch(() => "")) };
    return { url: publicUrl(env, path) };
  } catch (e) { return { err: "Storage 上传异常 " + scrub(env, e && e.message) }; }
}
async function tgFileBytes(env, fileId) {
  const g = await tg(env, "getFile", { file_id: fileId });
  if (!g || !g.ok) return { err: "getFile 失败：" + scrub(env, (g && g.description) || "无返回") };
  const p = g.result && g.result.file_path;
  if (!p) return { err: "Telegram 没给文件路径（文件可能已过期）" };
  try {
    const resp = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${p}`, { signal: AbortSignal.timeout(30000) });
    if (!resp.ok) return { err: "取文件失败 HTTP " + resp.status };
    return { buf: new Uint8Array(await resp.arrayBuffer()) };
  } catch (e) { return { err: "取文件异常 " + scrub(env, e && e.message) }; }
}

// 统一入库：mp4 字节 + 元信息 → Storage → videos 行 → 回执
async function ingestMp4(env, chatId, buf, meta) {
  const videoId = meta.videoId;
  const mp4 = publicUrl(env, "tg/" + videoId + ".mp4");
  const dup = await sbVideoExists(env, videoId);
  if (dup) {
    return send(env, chatId, `♻️ 这个已经入库过了，没重复存。\n🆔 <code>${esc(videoId)}</code>`);
  }
  const up = await uploadToBucket(env, "tg/" + videoId + ".mp4", buf, "video/mp4");
  if (up.err) return send(env, chatId, `❌ 存 Storage 失败，没入库：\n${esc(up.err)}\n\n检查 Dashboard → Storage 里 ${BUCKET} 桶（要存在、允许 video/mp4、公开读）。`);
  let thumbUrl = "";
  if (meta.thumbFileId) {
    const th = await tgFileBytes(env, meta.thumbFileId);
    if (th.buf && th.buf.byteLength < 2 * 1024 * 1024) {
      const tu = await uploadToBucket(env, "tg/" + videoId + ".jpg", th.buf, "image/jpeg");
      if (tu.url) thumbUrl = tu.url;
    }
  }
  const row = {
    video_id: videoId,
    title: String(meta.title || ("站主上传 " + today())).slice(0, 200),
    author: meta.author || "站主上传",
    thumbnail_url: thumbUrl,
    video_url: meta.sourcePage || mp4,
    source_page: meta.sourcePage || "",
    duration: meta.durationText || "",
    views: "",
    source_section: "upload",
    monsnode_video_id: "",
    has_mp4: true,
    needs_rescrape: false,
    mp4_checked_at: new Date().toISOString(),
    playable: true,
    retry_count: 0,
    removed: false,
    mp4_url: mp4,
    vip_early: false,
  };
  const ins = await sbInsertVideo(env, row);
  if (!ins.ok) {
    return send(env, chatId, `⚠️ 文件已传到 Storage，但插表失败（${ins.status}${ins.detail ? "：" + esc(ins.detail) : ""}）\n🆔 <code>${esc(videoId)}</code>\n🎞 ${esc(mp4)}`);
  }
  return send(env, chatId,
    `✅ 已入库（${ins.via === "service" ? "service_role" : "anon"}${ins.pk ? " · 行 id " + ins.pk : ""}）\n` +
    `🆔 <code>${esc(videoId)}</code>\n` +
    `📦 ${fmtBytes(buf.byteLength)} · ${esc(meta.durationText || "时长未知")}${meta.resolution ? " · " + esc(meta.resolution) : ""}\n` +
    `🗂 板块 upload · 🖼 封面 ${thumbUrl ? "有" : "无"}\n` +
    `🎞 <a href="${esc(mp4)}">.mp4 直链（站里能直接播）</a>` +
    (meta.sourcePage ? `\n📎 来源 ${esc(String(meta.sourcePage).slice(0, 120))}` : ""),
    { reply_markup: { inline_keyboard: [[{ text: "📥 再发一次", callback_data: "vid:" + videoId }, { text: "ℹ️ 详情", callback_data: "info:" + videoId }]] } });
}

// 入口 1 / 2：Telegram 文件（直接发来的，或 t.me 链接转发回来的）
async function ingestTgFile(env, chatId, file, opts = {}) {
  const uid = String(file.file_unique_id || file.file_id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  if (!uid) return send(env, chatId, "❌ 这条消息里没有可用的 file_id，入不了库。");
  const videoId = "tg_" + uid;
  const known = await sbVideoExists(env, videoId);
  if (known) return send(env, chatId, `♻️ 这个文件已经在库里了。\n🆔 <code>${esc(videoId)}</code>`, { reply_markup: { inline_keyboard: [[{ text: "📥 发视频", callback_data: "vid:" + videoId }]] } });
  const size = Number(file.file_size || 0);
  if (size > TG_FILE_MAX) {
    return send(env, chatId, `❌ ${(size / MB).toFixed(1)}MB，超过机器人取文件的硬上限 20MB，我拿不到本体。\n` +
      `1️⃣ 发它的 .mp4 直链，我 /import 拉（≤40MB）\n2️⃣ 压到 20MB 内再转给我\n3️⃣ 库里已有同片的话直接 /video ID`);
  }
  await send(env, chatId, `⏳ 正在取文件（${size ? (size / MB).toFixed(1) + "MB" : "大小未知"}）并入库…`);
  const got = await tgFileBytes(env, file.file_id);
  if (got.err) return send(env, chatId, "❌ " + esc(got.err));
  if (got.buf.byteLength > TG_FILE_MAX) return send(env, chatId, `❌ 实际 ${(got.buf.byteLength / MB).toFixed(1)}MB 超过 20MB，Telegram 不放行。`);
  const cap = String(file.caption || "").trim();
  return ingestMp4(env, chatId, got.buf, {
    videoId,
    title: opts.title || cap.split("\n")[0] || file.fileName || "",
    author: opts.author || (cap.match(/@[A-Za-z0-9_]{3,}/) || [""])[0] || "站主上传",
    durationText: file.duration ? fmtDur(file.duration) : "",
    resolution: resolution(mp4Guess(opts.sourcePage)),
    sourcePage: opts.sourcePage || "",
    thumbFileId: file.thumb && file.thumb.file_id,
  });
}
function mp4Guess(x) { return String(x || ""); }

// 入口 2：t.me 消息链接
async function ingestTmeLink(env, chatId, parsed) {
  let fwd;
  try {
    fwd = await tg(env, "forwardMessage", { chat_id: chatId, from_chat_id: parsed.chatId, message_id: parsed.messageId, disable_notification: true });
  } catch (e) { return send(env, chatId, "❌ 转发请求异常 " + esc(scrub(env, e && e.message))); }
  if (!fwd || !fwd.ok) {
    const d = String((fwd && fwd.description) || "无返回");
    const denied = /not a member|chat not found|Forbidden|kicked|no right/i.test(d);
    return send(env, chatId,
      `❌ 读不到这条消息（${esc(d.slice(0, 140))}）\n📌 ${esc(chatLabel(parsed.chatId))} · 消息 ${parsed.messageId}\n` +
      (denied
        ? `机器人不在那个频道里，Bot API 就没权限取里面的文件。\n私有频道：把 @${esc(env.BOT_USERNAME || "videodb_admin_bot")} 加为频道成员/管理员，然后再发一次这个链接。\n不想加的话：直接把那条视频转发给我，或发 .mp4 直链。`
        : `确认下消息号：t.me/c/频道内部ID/消息ID（或 t.me/用户名/消息ID）。`));
  }
  const msg = fwd.result;
  const file = pickVideoFile(msg);
  if (!file) {
    if (msg.message_id) await tg(env, "deleteMessage", { chat_id: chatId, message_id: msg.message_id });
    return send(env, chatId, `⚠️ ${esc(chatLabel(parsed.chatId))} 第 ${parsed.messageId} 条里没有 mp4 视频文件（可能是图片/文字/外链播放器）。` + (msg.text ? "\n文字：" + esc(String(msg.text).slice(0, 120)) : ""));
  }
  const r = await ingestTgFile(env, chatId, file, { sourcePage: parsed.link, title: String(msg.caption || "").split("\n")[0] });
  if (msg.message_id && env.INGEST_CLEAN !== "0") await tg(env, "deleteMessage", { chat_id: chatId, message_id: msg.message_id });
  return r;
}
// 入口 3：.mp4 直链
async function ingestMp4Link(env, chatId, url) {
  const dup = await sbFindByUrl(env, url);
  if (dup) return send(env, chatId, `♻️ 这个直链已经入库了。\n🆔 <code>${esc(dup.video_id)}</code>`, { reply_markup: { inline_keyboard: [[{ text: "📥 发视频", callback_data: "vid:" + dup.video_id }]] } });
  const size = await probeMp4Size(url);
  if (size === -1) return send(env, chatId, "❌ 这个地址打开不是视频（content-type 不对），没入库。\n🎞 " + esc(url));
  if (size != null && size > LINK_IMPORT_MAX) return send(env, chatId, `❌ ${(size / MB).toFixed(1)}MB，超过我能处理的 40MB，没入库。\n🎞 ${esc(url)}`);
  await send(env, chatId, `⏳ 正在拉这个直链并入库（${size ? (size / MB).toFixed(1) + "MB" : "大小未知"}）…`);
  let buf;
  try {
    const resp = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30000) });
    if (!resp.ok) return send(env, chatId, "❌ 下载失败 HTTP " + resp.status);
    buf = new Uint8Array(await resp.arrayBuffer());
  } catch (e) { return send(env, chatId, "❌ 下载异常 " + esc(scrub(env, e && e.message))); }
  if (buf.byteLength > LINK_IMPORT_MAX) return send(env, chatId, `❌ 实际 ${(buf.byteLength / MB).toFixed(1)}MB 超过 40MB，没入库。`);
  return ingestMp4(env, chatId, buf, { videoId: "ex_" + await sha1_12(url), title: "外链入库 " + today(), sourcePage: url });
}
async function checkBucket(env) {
  try {
    const r = await fetch(env.SUPABASE_URL + "/storage/v1/bucket/" + BUCKET, { headers: storageHeaders(env) });
    if (!r.ok) return `🪣 桶 ${BUCKET} 不存在（HTTP ${r.status}）→ Dashboard → Storage 建一个 public 桶，名字 ${BUCKET}`;
    const b = await r.json();
    return `🪣 桶 ${BUCKET} ${b.public ? "✅ 公开读" : "🔒 私有（入库的 mp4 直链会打不开）"}${b.file_size_limit ? " · 单文件上限 " + fmtBytes(b.file_size_limit) : ""}`;
  } catch (e) { return "🪣 取桶信息失败 " + scrub(env, e && e.message); }
}
// ================= 转发入库 (end) =================

// ---------- v1.6：安全过滤（非露骨）----------
// 站主明确要求：机器人不发露骨内容。查询层用 SAFE_QS 挡在 SQL 里，
// 发送层再过一次 isAdult()，双保险（RPC /random_playable 不受我们控制，必须客户端兜底）。
const ADULT_SECTION = "hsex";
const ADULT_ID_PREFIX = "hx_";               // hsex 站抓来的 id 前缀
const ADULT_HOSTS = ["hsex.men", "hdcdn.store"]; // 来源域名（页面/m3u8 都算）
const SAFE_QS = "source_section=not.like.*hsex*&video_id=not.like.hx_*";

function isAdult(v) {
  if (!v) return false;
  const sec = String(v.source_section || "").toLowerCase();
  const id = String(v.video_id || "").toLowerCase();
  const blob = [v.video_url, v.source_page, v.duration, v.mp4_url, v.thumbnail_url]
    .map((x) => String(x || "").toLowerCase()).join(" ");
  if (sec.includes(ADULT_SECTION)) return true;
  if (id.startsWith(ADULT_ID_PREFIX)) return true;
  return ADULT_HOSTS.some((h) => blob.includes(h));
}
function filterAdult(list) { return (list || []).filter((v) => !isAdult(v)); }

// ---------- v1.6：列表会话（内存翻页）----------
// 只放容器内存，冷启动会丢；丢了就让用户重新查一次，不写库、不存敏感东西。
const SESSIONS = new Map(); // token -> { chatId, qs, label, ids, per, createdAt }
const SESSION_TTL = 30 * 60 * 1000;
const PER_PAGE = 8;
let seq = 0;
function newToken() { return (Date.now().toString(36).slice(-5) + (++seq).toString(36)).slice(0, 10); }
function remember(qs, label, ids) {
  const token = newToken();
  SESSIONS.set(token, { qs, label, ids, per: PER_PAGE, createdAt: Date.now() });
  if (SESSIONS.size > 60) { // 简单淘汰，别攒着不放
    const now = Date.now();
    for (const [k, v] of SESSIONS) if (now - v.createdAt > SESSION_TTL) SESSIONS.delete(k);
    if (SESSIONS.size > 60) SESSIONS.delete(SESSIONS.keys().next().value);
  }
  return token;
}
function recall(token) {
  const ses = SESSIONS.get(token);
  if (!ses) return null;
  if (Date.now() - ses.createdAt > SESSION_TTL) { SESSIONS.delete(token); return null; }
  return ses;
}

// ---------- v1.6：小工具 ----------
// views 是 text 列，可能是 "95" / "1.2万" / "700万+" / "1,234"
function parseViews(x) {
  const str = String(x ?? "").replace(/[,\s+]/g, "");
  const m = str.match(/^(\d+(?:\.\d+)?)(万|w|亿|k|m)?/i);
  if (!m) return 0;
  let n = parseFloat(m[1]);
  const u = (m[2] || "").toLowerCase();
  if (u === "万" || u === "w") n *= 1e4;
  else if (u === "亿") n *= 1e8;
  else if (u === "k") n *= 1e3;
  else if (u === "m") n *= 1e6;
  return Math.round(n);
}
function fmtViews(n) {
  if (!n) return "0";
  if (n >= 1e8) return (n / 1e8).toFixed(1) + "亿";
  if (n >= 1e4) return (n / 1e4).toFixed(1) + "万";
  return String(n);
}
// 分辨率藏在 twimg 的 URL 路径里：.../vid/avc1/1280x720/xxx.mp4
function resolution(v) {
  const u = String((v && (v.mp4_url || v.duration)) || "");
  const m = u.match(/\/(\d{3,4})x(\d{3,4})\//);
  return m ? m[1] + "×" + m[2] : "";
}
function fmtBytes(n) {
  if (!n && n !== 0) return "未知";
  if (n < 1024) return n + "B";
  if (n < MB) return (n / 1024).toFixed(0) + "KB";
  if (n < 1024 * MB) return (n / MB).toFixed(1) + "MB";
  return (n / (1024 * MB)).toFixed(2) + "GB";
}
function daysAgo(n) { return new Date(Date.now() + 8 * 3600 * 1000 - n * 86400 * 1000).toISOString().slice(0, 10); }
function looksLikeId(t) { return /^(v\d{5,}|hx_\d+|\d{5,})$/i.test(String(t || "").trim()); }

async function sbDistinct(env, col, qs = "") {
  const r = await fetch(env.SUPABASE_URL + "/rest/v1/videos?select=" + col + ".distinct&limit=300&order=" + col + ".asc" + (qs ? "&" + qs : ""), { headers: sbHeaders(env, false) });
  if (!r.ok) return [];
  const rows = await r.json();
  return rows.map((x) => x[col]).filter(Boolean);
}
// 拉一批 id（只要主键 + 排序字段，翻页/聚合用，省流量）
async function sbIds(env, qs, limit = 200) {
  const list = await sbGet(env, `select=video_id&${SAFE_QS}&${qs}&limit=${limit}`);
  return filterAdult(list).map((r) => r.video_id).filter(Boolean);
}

function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function fmt(v) {
  const t = (v.title || "(无标题)").slice(0, 60);
  const when = (v.created_at || "").slice(0, 10);
  return `🎬 <b>${esc(t)}</b>\n🆔 <code>${esc(v.video_id)}</code> · 👤 ${esc(v.author || "?")} · 👁 ${v.views ?? 0}\n📂 ${esc(v.source_section || v.source_page || "?")} · 📅 ${when} · ${v.has_mp4 ? "✅可播" : "⚠️无mp4"}${v.needs_rescrape ? " · 🔁待重爬" : ""}\n🔗 ${esc(directMp4(v) || v.video_url || SITE)}`;
}

// ---------- mp4 helpers (start) —— tools/test_telegram_mp4.mjs 会单独 eval 这一段 ----------
// Telegram Bot API 上限：传 URL 让 TG 自己抓 ≤5MB；multipart 自己上传 ≤50MB（要更大得挂本地 Bot API server）。
const TG_URL_MAX = 5 * 1024 * 1024;
const TG_UPLOAD_MAX = 50 * 1024 * 1024;
const MB = 1024 * 1024;

// 只认 http(s) 且路径以 .mp4 结尾的（?tag=12 这类查询串不算，仍然算 mp4）
function isMp4Url(u) {
  if (!u || typeof u !== "string") return false;
  const t = u.trim();
  if (!/^https?:\/\//i.test(t)) return false;
  const path = t.split("#")[0].split("?")[0];
  return /\.mp4$/i.test(path);
}

// mp4_url 优先，duration 兜底（历史数据里 duration 字段被写进了 mp4 直链）
function directMp4(v) {
  for (const raw of [v && v.mp4_url, v && v.duration]) {
    if (isMp4Url(raw)) return raw.trim();
  }
  return null;
}

// 上传时用的文件名，保证是 .mp4 结尾
function mp4FileName(v, mp4) {
  const id = String((v && v.video_id) || "").replace(/[^\w.-]/g, "").slice(0, 40);
  return (id ? id : "video") + ".mp4";
}

async function probeMp4Size(url) {
  try {
    const h = await fetch(url, { method: "HEAD", redirect: "follow", signal: AbortSignal.timeout(5000) });
    if (!h.ok) return null;
    const ct = h.headers.get("content-type") || "";
    if (ct && !/mp4|octet-stream|video/i.test(ct)) return -1; // 明确不是视频，别发
    const len = h.headers.get("content-length");
    return len ? parseInt(len, 10) : null;
  } catch { return null; }
}

// 同一份字节按 method 上传（sendVideo / sendDocument）
async function uploadMp4Multipart(env, chatId, method, buf, fileName, caption, replyMarkup) {
  const fd = new FormData();
  fd.append("chat_id", String(chatId));
  fd.append(method === "sendDocument" ? "document" : "video", new Blob([buf], { type: "video/mp4" }), fileName);
  fd.append("caption", caption);
  fd.append("parse_mode", "HTML");
  if (method === "sendVideo") fd.append("supports_streaming", "true");
  if (replyMarkup) fd.append("reply_markup", JSON.stringify(replyMarkup));
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, { method: "POST", body: fd });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || (method + " " + r.status));
  return j;
}

/**
 * 把一条视频真正发出去。返回 { ok, mp4, size, reason, via }
 * 顺序：URL 直发 → 自己下载 multipart sendVideo → multipart sendDocument。
 * 任何一步失败都继续下一步，只有全部失败才让调用方退回文字（文字里给 .mp4 直链）。
 */
async function deliverMp4(env, chatId, v, caption, replyMarkup) {
  if (isAdult(v)) return { ok: false, reason: "blocked: 来源已排除（非露骨策略）" };
  const mp4 = directMp4(v);
  if (!mp4) return { ok: false, reason: "no_mp4" };
  const size = await probeMp4Size(mp4);
  if (size === -1) return { ok: false, mp4, reason: "not_video_content" };
  if (size != null && size > TG_UPLOAD_MAX) {
    return { ok: false, mp4, size, reason: "超过 50MB（" + Math.round(size / MB) + "MB），Telegram 机器人发不了原文件" };
  }
  // 1) 小文件先让 Telegram 直接拉外链，最省内存
  if (size == null || size <= TG_URL_MAX) {
    const r = await tg(env, "sendVideo", {
      chat_id: chatId, video: mp4, caption, parse_mode: "HTML", supports_streaming: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
    if (r && r.ok) return { ok: true, mp4, size, via: "url" };
  }
  // 2) 自己下载再上传（URL 发送失败 / 文件 5~50MB 都走这里）
  let buf = null;
  try {
    const resp = await fetch(mp4, { redirect: "follow", signal: AbortSignal.timeout(20000) });
    if (resp.ok) buf = await resp.arrayBuffer();
  } catch { buf = null; }
  if (!buf) return { ok: false, mp4, size, reason: "下载原视频失败" };
  if (buf.byteLength > TG_UPLOAD_MAX) {
    return { ok: false, mp4, size: buf.byteLength, reason: "超过 50MB（" + Math.round(buf.byteLength / MB) + "MB）" };
  }
  const fileName = mp4FileName(v, mp4);
  const errs = [];
  for (const method of ["sendVideo", "sendDocument"]) {
    try {
      await uploadMp4Multipart(env, chatId, method, buf, fileName, caption, replyMarkup);
      return { ok: true, mp4, size: buf.byteLength, via: method };
    } catch (e) { errs.push((e && e.message) || String(e)); }
  }
  return { ok: false, mp4, size: buf.byteLength, reason: errs[0] || "发送失败" };
}
// ---------- mp4 helpers (end) ----------
function videoKeyboard(v) {
  return { inline_keyboard: [
    [
      { text: "📥 发视频", callback_data: "vid:" + v.video_id },
      { text: "🔗 直链", callback_data: "link:" + v.video_id },
    ],
    [
      { text: "ℹ️ 详情", callback_data: "info:" + v.video_id },
      { text: "👤 同作者", callback_data: "same:" + v.video_id },
    ],
  ] };
}
async function handleSameAuthor(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const author = list[0].author || "";
  if (!author) return send(env, chatId, "这条没有作者信息。");
  const rows = await sbGet(env, `select=${FIELDS}&${SAFE_QS}&author=eq.${encodeURIComponent(author)}&video_id=neq.${encodeURIComponent(videoId)}&removed=not.is.true&order=id.desc&limit=20`);
  const others = filterAdult(rows).sort((a, b) => parseViews(b.views) - parseViews(a.views)).slice(0, 5);
  if (!others.length) return send(env, chatId, `👤 ${esc(author)} 没有其他视频了。`);
  await send(env, chatId, `👤 <b>${esc(author)}</b> 的其他视频（播放量前 5）：`);
  for (const v of others) await sendCard(env, chatId, v);
}
// 只有同作者按钮（视频已经发出去了，不用再发一遍）
function sameAuthorKeyboard(v) {
  return { inline_keyboard: [[{ text: "👤 同作者", callback_data: "same:" + v.video_id }]] };
}
async function sendCard(env, chatId, v) {
  // v1.4：能发视频就直接发，不用用户再点；发不了就发带封面图的卡片
  if (isAdult(v)) return send(env, chatId, `🚫 这条来源在排除名单里（hsex 板块），只给文字，不发内容：\n🆔 <code>${esc(v.video_id)}</code>`);
  if (directMp4(v) && (await trySendVideo(env, chatId, v))) return;
  const thumb = (v.thumbnail_url || "").trim();
  if (thumb) {
    const r = await tg(env, "sendPhoto", { chat_id: chatId, photo: thumb, caption: fmt(v), parse_mode: "HTML", reply_markup: videoKeyboard(v) });
    if (r.ok) return;
  }
  return send(env, chatId, fmt(v), { reply_markup: videoKeyboard(v) });
}
// 静默试发视频：成功 true，失败 false（不给用户发“发不了”的文字，调用方接着发卡片）
async function trySendVideo(env, chatId, v) {
  const r = await deliverMp4(env, chatId, v, fmt(v), sameAuthorKeyboard(v));
  return !!r.ok;
}
async function sendVideo(env, chatId, v) {
  if (isAdult(v)) return send(env, chatId, "🚫 这条来源在排除名单里（hsex 板块），不发。");
  // 尽量把视频本体发出去；实在发不出去，给的也一定是 .mp4 直链，不是站内页链接。
  // Telegram 限制：外链直发 ≤5MB、multipart 上传 ≤50MB（要更大得自建 Bot API server）。
  const cap = ((v.title || "(无标题)").slice(0, 200)) + "\n🆔 " + v.video_id;
  const r = await deliverMp4(env, chatId, v, cap, null);
  if (r.ok) return;
  if (r.mp4) {
    return send(env, chatId,
      "原视频文件没发出去（" + esc(String(r.reason || "未知原因")).slice(0, 120) + "），给你 .mp4 直链：\n" +
      esc(r.mp4) + (r.size ? "\n📦 约 " + Math.round(r.size / MB) + "MB" : ""));
  }
  return send(env, chatId, "这条没有 .mp4 直链（可能是 m3u8 流或没爬到源文件），只能发页面链接：\n" + fmt(v));
}
async function handleSendVideo(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  return sendVideo(env, chatId, list[0]);
}
// ---------- v1.6：当前列表（/next /prev 用） ----------
const LAST = new Map(); // chatId -> { token, page }
function navKeyboard(token, page, pages) {
  const row = [];
  if (page > 1) row.push({ text: "⏮ 上页", callback_data: `pg:${token}:${page - 1}` });
  row.push({ text: `${page}/${pages}`, callback_data: "noop" });
  if (page < pages) row.push({ text: "下页 ⏭", callback_data: `pg:${token}:${page + 1}` });
  row.push({ text: "🎲 随机", callback_data: "nav:random" });
  return { inline_keyboard: [row] };
}

// ---------- v1.6：Telegram 命令菜单（手机点 / 就能选） ----------
const BOT_COMMANDS = [
  { command: "help", description: "全部命令" },
  { command: "latest", description: "最新入库" },
  { command: "today", description: "今日新增" },
  { command: "top", description: "最热（按播放量数值）" },
  { command: "search", description: "搜标题/作者" },
  { command: "random", description: "随机一条可播" },
  { command: "lucky", description: "随机一屏" },
  { command: "author", description: "按作者看片" },
  { command: "authors", description: "视频最多的作者" },
  { command: "sections", description: "板块一览" },
  { command: "section", description: "按板块浏览" },
  { command: "untitled", description: "空标题待补" },
  { command: "broken", description: "不可播列表" },
  { command: "pending", description: "待重爬" },
  { command: "video", description: "发视频本体" },
  { command: "link", description: "只要 .mp4 直链" },
  { command: "file", description: "按文件发" },
  { command: "card", description: "只发封面" },
  { command: "probe", description: "探测大小" },
  { command: "info", description: "看详情" },
  { command: "next", description: "下一页" },
  { command: "prev", description: "上一页" },
  { command: "count", description: "数命中条数" },
  { command: "stats", description: "库统计" },
  { command: "status", description: "机器人自检" },
  { command: "menu", description: "切换按钮面板" },
  { command: "save", description: "教我入库" },
  { command: "import", description: "入库：t.me链接/mp4直链" },
  { command: "mine", description: "我上传入库的视频" },
  { command: "bucket", description: "Storage桶+写权限自检" },
  { command: "recrawl", description: "标记重爬" },
  { command: "del", description: "下架（需确认）" },
];
let cmdsDone = false;
async function safeSetMyCommands(env) {
  if (cmdsDone) return;
  cmdsDone = true;
  try { await tg(env, "setMyCommands", { commands: BOT_COMMANDS }); } catch (e) { /* 注册失败不影响用 */ }
}

// ---------- v1.6：列表消息 + 原地翻页 ----------
async function rowsByIds(env, ids) {
  if (!ids.length) return [];
  const list = await sbGet(env, `select=${FIELDS}&video_id=in.(${ids.map((x) => '"' + encodeURIComponent(x) + '"').join(",")})`);
  const map = new Map(list.map((r) => [r.video_id, r]));
  return ids.map((id) => map.get(id)).filter(Boolean);
}
function listPage(ses, page) {
  const total = ses.ids.length;
  const pages = Math.max(1, Math.ceil(total / ses.per));
  const p = Math.min(Math.max(1, page), pages);
  const slice = ses.ids.slice((p - 1) * ses.per, p * ses.per);
  const lines = slice.length
    ? slice.map((id, i) => `${(p - 1) * ses.per + i + 1}. <code>${esc(id)}</code>`)
    : ["（这批里没找到记录，可能已经下架）"];
  const text = `📃 <b>${esc(ses.label)}</b>　第 ${p}/${pages} 页（共 ${total} 条）\n` +
    lines.join("\n") +
    "\n\n点编号那行下面的按钮：📥 直接发视频本体（.mp4，≤50MB 自上传，>50MB 给直链）";
  const kb = { inline_keyboard: [] };
  for (const id of slice) {
    kb.inline_keyboard.push([
      { text: "📥 " + id, callback_data: "vid:" + id },
      { text: "ℹ️", callback_data: "info:" + id },
      { text: "🔗", callback_data: "link:" + id },
    ]);
  }
  const nav = [];
  if (p > 1) nav.push({ text: "⏮ 上页", callback_data: `pg:${ses.token}:${p - 1}` });
  nav.push({ text: `${p}/${pages}`, callback_data: "noop" });
  if (p < pages) nav.push({ text: "下页 ⏭", callback_data: `pg:${ses.token}:${p + 1}` });
  nav.push({ text: "🎲 随机", callback_data: "nav:random" });
  kb.inline_keyboard.push(nav);
  return { text, kb, pages, p };
}
async function showList(env, chatId, ids, label, qs) {
  if (!ids.length) return send(env, chatId, `没有符合条件的视频（${esc(label)}）。`);
  const token = remember(qs || "", label, ids);
  LAST.set(String(chatId), { token, page: 1 });
  const st = listPage({ token, label, ids, per: PER_PAGE }, 1);
  return send(env, chatId, st.text, { reply_markup: st.kb });
}
async function showPageEdit(env, chatId, messageId, token, page) {
  const ses = recall(token);
  if (!ses) return { ok: false, text: "这批已经过期（机器人重启或超过 30 分钟），重新查一次吧。" };
  const st = listPage({ token, label: ses.label, ids: ses.ids, per: ses.per }, page);
  const r = await tg(env, "editMessageText", {
    chat_id: chatId, message_id: messageId, text: st.text,
    parse_mode: "HTML", reply_markup: st.kb, disable_web_page_preview: true,
  });
  return { ok: !!r.ok, text: r.ok ? "" : "翻页失败（内容没变化？）" };
}

// ---------- v1.6：详情 / 取用的各种姿势 ----------
async function handleDetail(env, chatId, videoId, opt = {}) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, `没找到 <code>${esc(videoId)}</code>（确认 ID 有没有打错）。`);
  const v = list[0];
  const mp4 = directMp4(v);
  const size = opt.probe ? await probeMp4Size(mp4) : (mp4 ? null : -1);
  const res = resolution(v);
  const adult = isAdult(v);
  const flags = [
    v.playable ? "✅ playable" : "⚠️ 不可播",
    v.has_mp4 ? "has_mp4" : "无 has_mp4",
    v.needs_rescrape ? "🔁 待重爬" : null,
    v.vip_early ? "💎 VIP 抢先" : null,
    v.removed ? "🗑 已下架" : null,
    Number(v.retry_count) > 0 ? `重试 ${v.retry_count} 次` : null,
  ].filter(Boolean).join(" · ");
  const lines = [
    `🎬 <b>${esc((v.title || "(无标题)").slice(0, 200))}</b>`,
    `🆔 <code>${esc(v.video_id)}</code>${v.monsnode_video_id ? " · monsnode <code>" + esc(v.monsnode_video_id) + "</code>" : ""}`,
    `👤 ${esc(v.author || "?")} · 👁 ${fmtViews(parseViews(v.views))}（原值 ${esc(v.views || "空")}）`,
    `📂 ${esc(v.source_section || "?")} · 🕒 ${esc(v.duration || "无")}${res ? " · 📐 " + res : ""}`,
    `📅 入库 ${(v.created_at || "").slice(0, 16).replace("T", " ")} · 🔍 校验 ${(v.mp4_checked_at || "").slice(0, 10) || "无"}`,
    `🏷 ${flags || "—"}`,
  ];
  if (!adult && mp4) {
    lines.push(`🎞 <a href="${esc(mp4)}">.mp4 直链</a>${size > 0 ? " · 📦 " + fmtBytes(size) : ""}`);
  }
  if (v.video_url) lines.push(`🌐 ${esc(v.video_url)}`);
  return send(env, chatId, lines.join("\n"), {
    reply_markup: adult ? null : { inline_keyboard: [[
      { text: "📥 发视频", callback_data: "vid:" + v.video_id },
      { text: "🧱 按文件", callback_data: "doc:" + v.video_id },
      { text: "👤 同作者", callback_data: "same:" + v.video_id },
    ]] },
  });
}
async function handleLink(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const v = list[0];
  if (isAdult(v)) return send(env, chatId, "🚫 这条来源在排除名单里（hsex 板块），不发。");
  const mp4 = directMp4(v);
  if (!mp4) return send(env, chatId, `这条没有 .mp4 直链（可能是 m3u8 流或没爬到源文件）。\n🌐 ${esc(v.video_url || SITE)}`);
  const size = await probeMp4Size(mp4);
  return send(env, chatId, `🔗 <code>${esc(mp4)}</code>` + (size > 0 ? `\n📦 ${fmtBytes(size)} · ${Math.round(size / MB * 10) / 10}MB` : ""));
}
async function handleFile(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const v = list[0];
  const mp4 = directMp4(v);
  if (!mp4) return send(env, chatId, "这条没有 .mp4 直链，发不了文件。");
  const cap = ((v.title || "(无标题)").slice(0, 120)) + "\n🆔 " + v.video_id;
  const size = await probeMp4Size(mp4);
  if (size > TG_UPLOAD_MAX) return send(env, chatId, `📦 这个 ${(size / MB).toFixed(1)}MB，超过机器人上传上限 50MB，给你直链：\n${esc(mp4)}`);
  const resp = await fetch(mp4, { redirect: "follow", signal: AbortSignal.timeout(20000) });
  if (!resp.ok) return send(env, chatId, "❌ 下载失败 HTTP " + resp.status + "\n" + esc(mp4));
  const buf = new Uint8Array(await resp.arrayBuffer());
  const r = await uploadMp4Multipart(env, chatId, "sendDocument", buf, mp4FileName(v, mp4), cap, null);
  return r.ok ? undefined : send(env, chatId, "❌ 按文件发也没成功：" + esc(String(r.error && r.error.description || "").slice(0, 150)) + "\n" + esc(mp4));
}
async function handleCardOnly(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const v = list[0];
  const thumb = (v.thumbnail_url || "").trim();
  if (!thumb) return send(env, chatId, fmt(v));
  const r = await tg(env, "sendPhoto", { chat_id: chatId, photo: thumb, caption: fmt(v), parse_mode: "HTML", reply_markup: videoKeyboard(v) });
  if (!r.ok) return send(env, chatId, fmt(v));
}
async function handleProbe(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const v = list[0];
  const mp4 = directMp4(v);
  if (!mp4) return send(env, chatId, "这条没有 .mp4 直链，没什么可探的。\n" + fmt(v));
  const size = await probeMp4Size(mp4);
  const how = size < 0 ? "❌ HEAD 失败（源站挂了或防盗链）"
    : size <= TG_URL_MAX ? "🟢 可外链直发（≤5MB）"
    : size <= TG_UPLOAD_MAX ? "🟡 要自上传（≤50MB multipart）"
    : "🔴 超 50MB，只能给直链/网盘";
  return send(env, chatId, `📐 <code>${esc(videoId)}</code>\n📦 ${fmtBytes(size)} · ${resolution(v) || "分辨率未知"}\n${how}`);
}
async function handleCount(env, chatId, kw) {
  const total = await sbCount(env, `${SAFE_QS}&removed=not.is.true&or=(title.ilike.*${encodeURIComponent(kw)}*,author.ilike.*${encodeURIComponent(kw)}*)`, true);
  return send(env, chatId, total == null
    ? `🔢 「${esc(kw)}」数不清（查询超时），直接 /search ${esc(kw)} 看前几条。`
    : `🔢 「${esc(kw)}」命中约 ${total} 条（估算，不含排除板块）。要看就发 /search ${esc(kw)}`);
}

function today() { return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10); } // 北京时间

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}
async function send(env, chatId, text, extra = {}) {
  return tg(env, "sendMessage", { chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true, ...extra });
}

async function handleCommand(env, chatId, text) {
  const t = text.trim();
  // 底部按钮点过来的文字，先转成对应的命令/追问
  if (LABELS[t]) return handleCommand(env, chatId, LABELS[t]);
  if (INPUT_LABELS[t]) return askInput(env, chatId, INPUT_LABELS[t]);

  const [rawCmd, ...rest] = t.split(/\s+/);
  const cmd = rawCmd.toLowerCase();
  const arg = rest.join(" ").trim();
  const num = (def, max) => Math.min(Math.max(parseInt(arg, 10) || def, 1), max || 200);

  if (cmd === "/start" || cmd === "/help") {
    safeSetMyCommands(env); // 顺手把命令菜单注册上，手机上点 "/" 就能选
    return send(env, chatId,
      "📺 <b>video-db 机器人 v1.6</b>\n只认站主一个人。点底部按钮，直接发关键词=搜索，发视频ID=查详情；\n发视频文件 / t.me 链接 / .mp4 直链 = 入库。\n\n" +
      "<b>🔎 找片</b>\n" +
      "/latest [n] 最新　/today 今日　/yesterday 昨天\n" +
      "/top [n] 最热（近 600 条里按播放量数值排）　/hot 同 top\n" +
      "/search 关键词（标题/作者，全库）　/s 同上\n" +
      "/author 作者名（精确优先，模糊兜底）　/authors 视频最多的作者\n" + "/section 板块名　/sections 板块一览\n" +
      "/random 随机一条可播　/lucky 随机一屏　/untitled 空标题待补\n" +
      "/broken 不可播的　/pending 待重爬\n\n" +
      "<b>📥 取用</b>\n" +
      "/video ID 发视频本体（≤5MB 外链直发，≤50MB 自上传，更大给直链）\n" +
      "/link ID 只给 .mp4 直链　/file ID 强制按文件发\n" +
      "/card ID 只发封面卡片　/probe ID 只探大小　/info ID 详情\n\n" +
      "<b>📤 入库（写库，只有站主能用）</b>\n" +
      "直接把视频发我 / 转发给我 → 自动存 Storage 并进库（≤20MB）\n" +
      "/import https://t.me/c/1524782572/22096 → 从频道那条消息取视频入库\n" +
      "/import https://xxx/a.mp4 → 拉直链入库（≤40MB）\n" +
      "/save 看指引　/mine 我传的　/bucket 桶自检　入库 id 前缀 tg_ / ex_，板块 upload\n\n" +
      "<b>📊 运维</b>\n" +
      "/stats 库统计+近7天趋势　/count 关键词 命中数　/status 机器人自检\n" +
      "/recrawl ID 标记重爬　/del ID 下架（要确认）\n\n" +
      "<b>🧭 交互</b>\n" +
      "/next /prev 翻上一条列表　/page n 跳页　/same ID 同作者\n" +
      "/menu browse|tools 切换按钮面板　/cmds 重注册命令菜单　/about 站点信息\n\n" +
      "🚫 已固定排除 hsex 板块 / hx_ 开头的露骨来源，任何命令都不会发那些内容。\n" +
      "🌐 " + SITE,
      { reply_markup: menuKeyboard("browse") });
  }

  if (cmd === "/menu") return send(env, chatId, arg === "tools" ? "🧱 取用/运维面板：" : "🔎 浏览面板：", { reply_markup: menuKeyboard(arg === "tools" ? "tools" : "browse") });

  if (cmd === "/cmds") {
    const r = await tg(env, "setMyCommands", { commands: BOT_COMMANDS });
    return send(env, chatId, r.ok ? "✅ 命令菜单已注册，在输入框点 / 就能看到。" : "❌ 注册失败：" + esc(JSON.stringify(r).slice(0, 150)));
  }

  if (cmd === "/about") {
    return send(env, chatId, `📺 <b>video-db</b>\n🌐 ${esc(SITE)}\n🗃 Supabase 项目 fejspvbckgkbmfyoxiub · videos 表\n🤖 机器人 v1.6（Supabase Edge Function: telegram-bot）\n🚫 露骨板块已在查询层排除`);
  }

  if (cmd === "/status") {
    const me = await tg(env, "getMe", {});
    const hook = await tg(env, "getWebhookInfo", {});
    const miss = ["BOT_TOKEN", "ADMIN_ID", "SUPABASE_URL", "SUPABASE_ANON_KEY"].filter((k) => !env[k]);
    const svc = env.SUPABASE_SERVICE_KEY ? "✅ 已配置" : "❌ 未配置（入库/重爬/下架写不了）";
    let db = "✅";
    try { await sbGet(env, `select=video_id&${SAFE_QS}&limit=1`); } catch (e) { db = "❌ " + esc(e.message); }
    const hi = hook.result || {};
    return send(env, chatId,
      `🧾 <b>机器人自检</b>\n` +
      `🤖 ${esc(me.username || "?")}（id ${esc(String(me.id ?? "?"))}）${me.can_join_groups ? "" : " · ⚠️ 不能进群"}\n` +
      `🔐 环境变量：${miss.length ? "缺 " + esc(miss.join(", ")) : "✅ 齐（密钥不显示）"}\n` +
      `🗄 数据库：${db}\n` +
      `🔑 写库 service ${svc}\n` +
      `${await checkBucket(env)}\n` +
      `🪝 webhook：${esc(String(hi.url || "未设置"))}${hi.pending_action_count ? " · 排队 " + hi.pending_action_count : ""}\n` +
      (hi.last_error_message ? `⚠️ 上次错误：${esc(String(hi.last_error_message).slice(0, 120))}\n` : "") +
      `🕒 ${today()} ${new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 16)}（UTC+8）`);
  }

  if (cmd === "/stats") {
    const [total, playable, todayN, yestN, pending, broken] = await Promise.all([
      sbCount(env, "removed=not.is.true", true),
      sbCount(env, "removed=not.is.true&playable=is.true", true),
      sbCount(env, "removed=not.is.true&created_at=gte." + today() + "T00:00:00"),
      sbCount(env, "removed=not.is.true&created_at=gte." + daysAgo(1) + "T00:00:00&created_at=lt." + today() + "T00:00:00"),
      sbCount(env, "needs_rescrape=is.true&removed=not.is.true"),
      sbCount(env, "playable=is.false&removed=not.is.true", true),
    ]);
    const show = (n) => (n == null ? "查不出（超时）" : n.toLocaleString());
    const bar = [];
    for (let i = 6; i >= 0; i--) {
      const d = daysAgo(i);
      const n = await sbCount(env, `removed=not.is.true&created_at=gte.${d}T00:00:00&created_at=lt.${i === 0 ? "2999-01-01" : daysAgo(i - 1)}T00:00:00`);
      bar.push(`${d.slice(5)} ${n == null ? "—" : n}`);
    }
    return send(env, chatId,
      `📊 <b>video-db 概览 ${today()}</b>\n\n` +
      `总量（估算）：${show(total)}\n可播：${show(playable)}\n不可播（估算）：${show(broken)}\n` +
      `今日新增：${show(todayN)}\n昨日新增：${show(yestN)}\n待重爬：${show(pending)}\n\n` +
      `📈 近 7 天入库\n` + bar.join("　") + "\n\n" +
      `🚫 以上均不含 hsex 露骨板块（${show(await sbCount(env, "source_section=like.*hsex*", true))} 条被排除）`);
  }

  // ---------- 找片 ----------
  if (cmd === "/latest" || cmd === "/new") {
    const ids = await sbIds(env, "removed=not.is.true&order=created_at.desc", num(20, 200));
    return showList(env, chatId, ids, "🆕 最新入库", `removed=not.is.true&order=created_at.desc`);
  }
  if (cmd === "/today") {
    const ids = await sbIds(env, `removed=not.is.true&created_at=gte.${today()}T00:00:00&order=created_at.desc`, num(50, 200));
    return showList(env, chatId, ids, `📅 今日新增 ${today()}`, `removed=not.is.true&created_at=gte.${today()}T00:00:00&order=created_at.desc`);
  }
  if (cmd === "/yesterday") {
    const qs = `removed=not.is.true&created_at=gte.${daysAgo(1)}T00:00:00&created_at=lt.${today()}T00:00:00&order=created_at.desc`;
    const ids = await sbIds(env, qs, num(50, 200));
    return showList(env, chatId, ids, `📅 昨日新增 ${daysAgo(1)}`, qs);
  }
  if (cmd === "/top" || cmd === "/hot") {
    const win = 600;
    const rows = await sbGet(env, `select=video_id,views&${SAFE_QS}&removed=not.is.true&order=created_at.desc&limit=${win}`);
    const sorted = filterAdult(rows).sort((a, b) => parseViews(b.views) - parseViews(a.views)).slice(0, num(20, 100));
    if (!sorted.length) return send(env, chatId, "没有可比的数据。");
    const lines = sorted.map((r, i) => `${i + 1}. <code>${esc(r.video_id)}</code> · 👁 ${fmtViews(parseViews(r.views))}`);
    const ids = sorted.map((r) => r.video_id);
    const token = remember("", "🔥 热门", ids);
    LAST.set(String(chatId), { token, page: 1 });
    return send(env, chatId,
      `🔥 <b>近 ${win} 条里最热</b>（views 是文本列，取回来按数值现算；要更早的热门就多翻几页）\n` + lines.join("\n"),
      { reply_markup: navKeyboard(token, 1, Math.ceil(ids.length / PER_PAGE)) });
  }
  if (cmd === "/search" || cmd === "/s") {
    if (!arg) return askInput(env, chatId, "search");
    const qs = `removed=not.is.true&or=(title.ilike.*${encodeURIComponent(arg)}*,author.ilike.*${encodeURIComponent(arg)}*)&order=created_at.desc`;
    const ids = await sbIds(env, qs, 200);
    if (!ids.length) return send(env, chatId, `没搜到「${esc(arg)}」。换个词，或 /count ${esc(arg)} 看命中数。`);
    return showList(env, chatId, ids, `🔍 「${arg}」命中 ${ids.length} 条`, qs);
  }
  if (cmd === "/count") {
    if (!arg) return askInput(env, chatId, "count");
    return handleCount(env, chatId, arg);
  }
  if (cmd === "/author") {
    if (!arg) return askInput(env, chatId, "author");
    let ids = await sbIds(env, `removed=not.is.true&author=eq.${encodeURIComponent(arg)}&order=created_at.desc`, 200);
    if (!ids.length) ids = await sbIds(env, `removed=not.is.true&author=ilike.*${encodeURIComponent(arg)}*&order=created_at.desc`, 200);
    if (!ids.length) return send(env, chatId, `没有作者「${esc(arg)}」的视频。/authors 看看有哪些作者。`);
    return showList(env, chatId, ids, `👤 ${arg}（${ids.length} 条）`, `removed=not.is.true&author=ilike.*${encodeURIComponent(arg)}*&order=created_at.desc`);
  }
  if (cmd === "/authors") {
    const rows = await sbGet(env, `select=author&${SAFE_QS}&removed=not.is.true&author=neq.&order=id.desc&limit=1500`);
    const cnt = new Map();
    for (const r of rows) { const a = (r.author || "").trim(); if (a && !cnt.has(a)) cnt.set(a, (cnt.get(a) || 0) + 1); else if (a) cnt.set(a, cnt.get(a) + 1); }
    const top = [...cnt.entries()].sort((a, b) => b[1] - a[1]).slice(0, num(15, 40));
    if (!top.length) return send(env, chatId, "最近这批没有作者信息。");
    return send(env, chatId, `👤 <b>近 ${rows.length} 条里视频最多的作者</b>\n` +
      top.map(([a, n], i) => `${i + 1}. ${esc(a)} · ${n}`).join("\n") + "\n\n看某人的片：/author 名字");
  }
  if (cmd === "/sections" || cmd === "/tags") {
    const secs = await sbDistinct(env, "source_section");
    const list = secs.filter((x) => !/hsex/i.test(String(x))).slice(0, 40);
    if (!list.length) return send(env, chatId, "取不到板块列表。");
    const kb = { inline_keyboard: [] };
    for (let i = 0; i < list.length; i += 2) {
      kb.inline_keyboard.push(list.slice(i, i + 2).map((x) => ({ text: String(x).slice(0, 22), callback_data: "sec:" + String(x).slice(0, 24) })));
    }
    return send(env, chatId, `🗂 <b>板块（source_section 去重，已剔除露骨）</b>\n点一下就浏览这个板块，也可以 /section 名字`, { reply_markup: kb });
  }
  if (cmd === "/section" || cmd === "/tag") {
    if (!arg) return handleCommand(env, chatId, "/sections");
    if (/hsex/i.test(arg)) return send(env, chatId, "🚫 露骨板块按约定不浏览、不发送。");
    const qs = `removed=not.is.true&source_section=like.*${encodeURIComponent(arg)}*&order=created_at.desc`;
    const ids = await sbIds(env, qs, 200);
    return showList(env, chatId, ids, `🗂 板块「${arg}」${ids.length} 条`, qs);
  }
  if (cmd === "/untitled") {
    const ids = await sbIds(env, "removed=not.is.true&title=eq.&order=id.desc", num(30, 200));
    return showList(env, chatId, ids, "🧩 空标题（待补全）", "removed=not.is.true&title=eq.&order=id.desc");
  }
  if (cmd === "/broken") {
    const ids = await sbIds(env, "removed=not.is.true&playable=is.false&order=created_at.desc", num(30, 200));
    return showList(env, chatId, ids, "⚠️ 不可播（playable=false）", "removed=not.is.true&playable=is.false&order=created_at.desc");
  }
  if (cmd === "/pending") {
    const ids = await sbIds(env, "removed=not.is.true&needs_rescrape=is.true&order=created_at.desc", num(50, 200));
    return showList(env, chatId, ids, "🔁 待重爬", "removed=not.is.true&needs_rescrape=is.true&order=created_at.desc");
  }
  if (cmd === "/random" || cmd === "/rnd") {
    for (let i = 0; i < 4; i++) {
      try {
        const list = filterAdult(await sbRpc(env, "random_playable", { p_limit: 3 }));
        if (list.length) return sendCard(env, chatId, list[Math.floor(Math.random() * list.length)]);
      } catch (e) { /* 换兜底查询 */ }
    }
    const list = filterAdult(await sbGet(env, `select=${FIELDS}&${SAFE_QS}&removed=not.is.true&playable=is.true&order=created_at.desc&limit=1`));
    if (!list.length) return send(env, chatId, "随机失败了（RPC 和兜底都没给东西），再点一次。");
    return sendCard(env, chatId, list[0]);
  }
  if (cmd === "/lucky") {
    let rows = [];
    try { rows = filterAdult(await sbRpc(env, "random_playable", { p_limit: 24 })); } catch (e) { rows = []; }
    if (!rows.length) return send(env, chatId, "随机失败了，/random 单条试试。");
    const ids = rows.map((r) => r.video_id);
    const shuffled = ids.sort(() => Math.random() - 0.5).slice(0, num(16, 24));
    return showList(env, chatId, shuffled, "🎲 随机一屏", "");
  }

  // ---------- 取用 ----------
  if (cmd === "/video" || cmd === "/send") {
    if (!arg) return askInput(env, chatId, "video");
    return handleSendVideo(env, chatId, arg);
  }
  if (cmd === "/link") { if (!arg) return askInput(env, chatId, "link"); return handleLink(env, chatId, arg); }
  if (cmd === "/file" || cmd === "/doc") { if (!arg) return askInput(env, chatId, "file"); return handleFile(env, chatId, arg); }
  if (cmd === "/card" || cmd === "/poster") { if (!arg) return askInput(env, chatId, "card"); return handleCardOnly(env, chatId, arg); }
  if (cmd === "/probe" || cmd === "/size") { if (!arg) return askInput(env, chatId, "probe"); return handleProbe(env, chatId, arg); }
  if (cmd === "/info" || cmd === "/detail" || cmd === "/i") {
    if (!arg) return askInput(env, chatId, "info");
    return handleDetail(env, chatId, arg, { probe: true });
  }
  if (cmd === "/same") {
    if (!arg) return send(env, chatId, "用法：/same 视频ID，或点每条视频下面的 👤 同作者");
    return handleSameAuthor(env, chatId, arg);
  }

  // ---------- 翻页 ----------
  if (cmd === "/next" || cmd === "/prev" || cmd === "/page") {
    const cur = LAST.get(String(chatId));
    if (!cur) return send(env, chatId, "现在没有可翻的列表，先 /latest 或 /search 关键词。");
    const ses = recall(cur.token);
    if (!ses) return send(env, chatId, "上一批已经过期（超过 30 分钟或机器人重启），重新查一次吧。");
    const pages = Math.max(1, Math.ceil(ses.ids.length / ses.per));
    const page = cmd === "/page" ? (parseInt(arg, 10) || cur.page) : cmd === "/next" ? cur.page + 1 : cur.page - 1;
    if (page < 1 || page > pages) return send(env, chatId, `第 ${page} 页不在范围（1-${pages}）。`);
    return showList(env, chatId, ses, page, { edit: null });
  }

  // ---------- 写操作（沿用原有两个） ----------
  // ---------- v1.6：入库 ----------
  if (cmd === "/save") return askInput(env, chatId, "save");
  if (cmd === "/import" || cmd === "/ingest" || cmd === "/push") {
    if (!arg) return askInput(env, chatId, "save");
    const tme = parseTmeLink(arg);
    if (tme) {
      if (tme.bad) return send(env, chatId, "🔗 " + esc(tme.bad));
      await send(env, chatId, `🔎 正在从 ${esc(chatLabel(tme.chatId))} 取第 ${tme.messageId} 条…`);
      return ingestTmeLink(env, chatId, tme);
    }
    const mp4 = isMp4Link(arg);
    if (mp4) return ingestMp4Link(env, chatId, mp4);
    if (!arg.startsWith("http")) return send(env, chatId, "📥 /import 只认两种输入：\n· t.me 消息链接（公开 t.me/xxx/123，私有 t.me/c/频道ID/消息ID）\n· .mp4 直链\n想把库里的视频发给自己，用 /video ID。");
    return send(env, chatId, "❌ 这个链接不是 .mp4 直链（站内页面链接我拉不到文件本体）。\n🎞 " + esc(arg));
  }
  if (cmd === "/mine") {
    const n2 = num(20, 100);
    const ids = await sbIds(env, "source_section=eq.upload&order=id.desc&limit=" + n2, n2);
    if (!ids.length) return send(env, chatId, "还没有入库的视频。发个视频给我，或 /import 链接。", { reply_markup: { inline_keyboard: [[{ text: "📤 教我入库", callback_data: "noop" }]] } });
    return send(env, chatId, `📦 已入库 ${ids.length} 条（最新在前）：\n<code>${esc(ids.join(", "))}</code>`, {
      reply_markup: { inline_keyboard: [[{ text: "📥 发最新这条", callback_data: "vid:" + ids[0] }, { text: "ℹ️ 详情", callback_data: "info:" + ids[0] }]] },
    });
  }
  if (cmd === "/bucket") {
    const lines = [await checkBucket(env), "🔑 写库密钥 " + (env.SUPABASE_SERVICE_KEY ? "✅ 已配置" : "❌ 未配置 → 插表会被 RLS 挡（videos 只放行了 SELECT）")];
    let cnt = null;
    try { cnt = await sbCount(env, "source_section=eq.upload", false); } catch (e) {}
    lines.push("📦 upload 板块已入库 " + (cnt == null ? "?" : cnt) + " 条");
    return send(env, chatId, lines.join("\n"));
  }

  if (cmd === "/recrawl") {
    if (!arg) return askInput(env, chatId, "recrawl");
    const r = await sbPatch(env, arg, { needs_rescrape: true });
    return send(env, chatId, r.ok
      ? `🔁 已标记待重爬：<code>${esc(arg)}</code>（走 ${r.via} 权限）\n下一轮 mp4 回填补齐后会变可播，/pending 看队列。`
      : `❌ 标记失败（${r.status}），可能是 RLS 挡住了写操作，需要填 SUPABASE_SERVICE_KEY。`);
  }
  if (cmd === "/del") {
    if (!arg) return askInput(env, chatId, "del");
    return send(env, chatId, `确定下架 <code>${esc(arg)}</code> 吗？（只是 removed=true，不删数据）`, {
      reply_markup: { inline_keyboard: [[
        { text: "✅ 确认下架", callback_data: "del:" + arg },
        { text: "❌ 取消", callback_data: "cancel" },
      ]] },
    });
  }

  // 直接发个 ID 就当查详情
  if (looksLikeId(t)) return handleDetail(env, chatId, t, { probe: true });

  // 既不是指令也不是按钮 → 当搜索
  return handleCommand(env, chatId, "/search " + t);
}

const env = {
  BOT_TOKEN: Deno.env.get("BOT_TOKEN") ?? "",
  ADMIN_ID: Deno.env.get("ADMIN_ID") ?? "",
  SUPABASE_URL: Deno.env.get("SUPABASE_URL") ?? "",
  SUPABASE_ANON_KEY: Deno.env.get("SUPABASE_ANON_KEY") ?? "",
  SUPABASE_SERVICE_KEY: Deno.env.get("SUPABASE_SERVICE_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  BOT_USERNAME: (Deno.env.get("BOT_USERNAME") || "videodb_admin_bot").replace(/^@/, ""),
  INGEST_CLEAN: Deno.env.get("INGEST_CLEAN") ?? "1",
};

async function handleUpdate(request) {
  if (request.method !== "POST") return new Response("video-db bot ok", { status: 200 });
  let update;
  try { update = await request.json(); } catch { return new Response("bad json", { status: 400 }); }

  if (update.callback_query) {
    const cq = update.callback_query;
    const chatId = cq.message.chat.id;
    if (String(chatId) !== String(env.ADMIN_ID)) { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "不是站主" }); return new Response("ok"); }
    if (cq.data === "cancel") { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "已取消" }); await send(env, chatId, "已取消，没删。"); return new Response("ok"); }
    if (cq.data?.startsWith("vid:")) {
      const vid = cq.data.slice(4);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "正在发视频…" });
      await send(env, chatId, "正在找这条的原视频…");
      await handleSendVideo(env, chatId, vid);
      return new Response("ok");
    }
    if (cq.data?.startsWith("same:")) {
      const vid = cq.data.slice(5);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "正在找同作者视频…" });
      await handleSameAuthor(env, chatId, vid);
      return new Response("ok");
    }
    if (cq.data === "noop") { await tg(env, "answerCallbackQuery", { callback_query_id: cq.id }); return new Response("ok"); }
    if (cq.data?.startsWith("pg:")) {
      const [, token, pn] = cq.data.split(":");
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id });
      const r = await showPageEdit(env, chatId, cq.message.message_id, token, parseInt(pn, 10) || 1);
      if (r && !r.ok && r.text) await send(env, chatId, esc(r.text));
      return new Response("ok");
    }
    if (cq.data?.startsWith("info:")) {
      const vid = cq.data.slice(5);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "查详情…" });
      await handleDetail(env, chatId, vid, { probe: true });
      return new Response("ok");
    }
    if (cq.data?.startsWith("link:")) {
      const vid = cq.data.slice(5);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "取直链…" });
      await handleLink(env, chatId, vid);
      return new Response("ok");
    }
    if (cq.data?.startsWith("doc:")) {
      const vid = cq.data.slice(4);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "按文件发…" });
      await send(env, chatId, "正在按文件发这条…");
      await handleFile(env, chatId, vid);
      return new Response("ok");
    }
    if (cq.data?.startsWith("sec:")) {
      const name = cq.data.slice(4);
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "浏览板块…" });
      await handleCommand(env, chatId, "/section " + name);
      return new Response("ok");
    }
    if (cq.data === "nav:random") {
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "随机来一条…" });
      await handleCommand(env, chatId, "/random");
      return new Response("ok");
    }
    if (cq.data === "nav:mine") {
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: "看我传的…" });
      await handleCommand(env, chatId, "/mine");
      return new Response("ok");
    }
    if (cq.data?.startsWith("del:")) {
      const vid = cq.data.slice(4);
      const r = await sbPatch(env, vid, { removed: true });
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: r.ok ? "已下架" : "失败" });
      await send(env, chatId, r.ok ? `🗑 已下架：<code>${esc(vid)}</code>` : `❌ 下架失败（${r.status}），可能需要填 SUPABASE_SERVICE_KEY。`);
      return new Response("ok");
    }
    return new Response("ok");
  }

  const msg = update.message || update.edited_message;
  if (!msg) return new Response("ok");
  const chatId = msg.chat?.id;
  if (String(chatId) !== String(env.ADMIN_ID)) {
    if (msg.text) await send(env, chatId, "这个机器人只认 video-db 站主，不对外服务。");
    return new Response("ok");
  }

  // ---------- v1.6：入口 1，直接发/转发过来的视频文件 → 入库 ----------
  const incoming = pickVideoFile(msg);
  if (incoming) {
    incoming.duration = msg.video && msg.video.duration;
    try { await ingestTgFile(env, chatId, incoming, { title: (msg.caption || "").split("\n")[0] }); }
    catch (e) { await send(env, chatId, "❌ 入库出错：" + esc(scrub(env, e && e.message))); }
    return new Response("ok");
  }

  if (!msg.text) return new Response("ok");
  // v1.2：用户回的是机器人追问的那句（force_reply），按追问的内容当输入，不用再打 /
  // v1.3：既不是按钮也不是指令、也不是回追问的文字，直接当搜索关键词
  let text = msg.text;
  const t = text.trim();
  const isLabelOrCmd = t.startsWith("/") || LABELS[t] || INPUT_LABELS[t];
  if (!isLabelOrCmd) {
    const rt = msg.reply_to_message?.text || "";
    const hit = Object.keys(PROMPTS).find((k) => rt.startsWith(PROMPTS[k]));
    if (hit === "save") { text = "/import " + t; }        // 回追问的那句 → 当入库输入
    else if (parseTmeLink(t) || isMp4Link(t)) { text = "/import " + t; } // 没点按钮直接甩链接 → 入库
    else text = hit ? "/" + (hit === "info" ? "info" : hit) + " " + t : "/search " + t;
  }
  try { await handleCommand(env, chatId, text); }
  catch (e) { await send(env, chatId, "❌ 出错了：" + esc(scrub(env, e && e.message))); }
  return new Response("ok");
}

Deno.serve((request) => handleUpdate(request));
