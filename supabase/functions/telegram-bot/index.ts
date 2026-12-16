/**
 * video-db Telegram 管理机器人 — Supabase Edge Functions 版 v1.5（发视频修复版）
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

// ---------- v1.2：底部按钮键盘 ----------
const MENU_KEYBOARD = {
  keyboard: [
    [{ text: "📊 统计" }, { text: "🆕 最新" }],
    [{ text: "🔥 热门" }, { text: "🎲 随机" }],
    [{ text: "🔍 搜索" }, { text: "🔁 待重爬" }],
    [{ text: "ℹ️ 查视频" }, { text: "📥 发视频" }],
    [{ text: "🔁 标记重爬" }, { text: "🗑 下架" }],
    [{ text: "🏠 菜单" }],
  ],
  resize_keyboard: true,
  is_persistent: true,
};
// 点按钮直接跑的（不用输入）
const LABELS = {
  "📊 统计": "/stats",
  "🆕 最新": "/latest",
  "🔥 热门": "/top",
  "🎲 随机": "/random",
  "🔁 待重爬": "/pending",
  "🏠 菜单": "/start",
};
// 点按钮后要追问一句、等用户回文字的
const INPUT_LABELS = {
  "🔍 搜索": "search",
  "ℹ️ 查视频": "info",
  "📥 发视频": "video",
  "🔁 标记重爬": "recrawl",
  "🗑 下架": "del",
};
const PROMPTS = {
  search: "🔍 请直接发送要搜的关键词",
  info: "ℹ️ 请直接发送视频ID",
  video: "📥 请直接发送视频ID，我把原视频发给你",
  recrawl: "🔁 请直接发送要标记重爬的视频ID",
  del: "🗑 请直接发送要下架的视频ID",
};
async function askInput(env, chatId, kind) {
  return send(env, chatId, PROMPTS[kind] + "（不用加 /，直接发文字就行，不想弄了就点 🏠 菜单）", {
    reply_markup: {
      force_reply: true,
      input_field_placeholder: kind === "search" ? "比如：猫" : "比如：视频ID",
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
  return { inline_keyboard: [[
    { text: "📥 发视频", callback_data: "vid:" + v.video_id },
    { text: "👤 同作者", callback_data: "same:" + v.video_id },
  ]] };
}
async function handleSameAuthor(env, chatId, videoId) {
  const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(videoId)}&limit=1`);
  if (!list.length) return send(env, chatId, "没找到这个视频。");
  const author = list[0].author || "";
  if (!author) return send(env, chatId, "这条没有作者信息。");
  const others = await sbGet(env, `select=${FIELDS}&author=eq.${encodeURIComponent(author)}&video_id=neq.${encodeURIComponent(videoId)}&removed=not.is.true&order=views.desc&limit=5`);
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
  // v1.2：底部按钮点过来的文字，先转成对应的命令/追问
  if (LABELS[t]) return handleCommand(env, chatId, LABELS[t]);
  if (INPUT_LABELS[t]) return askInput(env, chatId, INPUT_LABELS[t]);

  const [cmd, ...rest] = t.split(/\s+/);
  const arg = rest.join(" ").trim();

  if (cmd === "/start" || cmd === "/help") {
    return send(env, chatId,
      "📺 <b>video-db 管理机器人</b>\n只认站主一个人。不用打指令，点下面的按钮就行，直接发文字就是搜索。\n\n" +
      "📊 统计 — 总量 / 今日新增 / 待重爬\n" +
      "🆕 最新 — 最新 5 条\n" +
      "🔥 热门 — 播放量前 5\n" +
      "🎲 随机 — 随机一条\n" +
      "🔍 搜索 — 直接发关键词就行，也能点按钮\n" +
      "🔁 待重爬 — 待重爬列表（前 10）\n" +
      "ℹ️ 查视频 — 点一下再发视频ID\n" +
      "📥 发视频 — 能直接发的视频不用点，自己就发过来了；发不了的卡片上有按钮\n" +
      "👤 同作者 — 每条视频下面的按钮，看这个作者的其他视频\n" +
      "🔁 标记重爬 / 🗑 下架 — 点一下再发视频ID，下架要先点确认",
      { reply_markup: MENU_KEYBOARD });
  }

  if (cmd === "/stats") {
    const [total, todayN, pending] = await Promise.all([
      sbCount(env, "removed=not.is.true", true),
      sbCount(env, "removed=not.is.true&created_at=gte." + today() + "T00:00:00"),
      sbCount(env, "needs_rescrape=is.true&removed=not.is.true"),
    ]);
    // 注意：has_mp4 全量 count 在 20 万条表上会 500 超时，实测已确认，所以 /stats 不查它
    const show = (n) => (n == null ? "查不出（表太大超时）" : String(n));
    return send(env, chatId,
      `📊 <b>video-db 今日概览 ${today()}</b>\n\n` +
      `总量（估算）：${show(total)} 条\n今日新增：${show(todayN)} 条\n待重爬：${show(pending)} 条`);
  }

  if (cmd === "/latest") {
    const list = await sbGet(env, `select=${FIELDS}&removed=not.is.true&order=created_at.desc&limit=5`);
    if (!list.length) return send(env, chatId, "库里暂时没有视频。");
    for (const v of list) await sendCard(env, chatId, v);
    return;
  }

  if (cmd === "/top") {
    const list = await sbGet(env, `select=${FIELDS}&removed=not.is.true&order=views.desc&limit=5`);
    for (const v of list) await sendCard(env, chatId, v);
    return;
  }

  if (cmd === "/search") {
    if (!arg) return askInput(env, chatId, "search");
    const list = await sbGet(env, `select=${FIELDS}&removed=not.is.true&title=ilike.*${encodeURIComponent(arg)}*&order=created_at.desc&limit=5`);
    if (!list.length) return send(env, chatId, `没搜到「${esc(arg)}」。换个词试试，短词只搜最近 14 天是站里的规则，机器人这边是全库搜。`);
    for (const v of list) await sendCard(env, chatId, v);
    return;
  }

  if (cmd === "/random") {
    // 站里现成的服务端函数 random_playable（TABLESAMPLE 采样，已授权 anon）；
    // 深分页 offset 十几万在 20 万行表上必超时，v3.0.2 已踩过这个坑。
    // 实测：两次调用 0.98 秒 / 0.74 秒，结果不同，都是可播视频。
    try {
      const list = await sbRpc(env, "random_playable", { p_limit: 1 });
      if (list.length) return sendCard(env, chatId, list[0]);
    } catch (e) { /* RPC 失败就兜底走最新一条 */ }
    const list = await sbGet(env, `select=${FIELDS}&removed=not.is.true&playable=is.true&order=created_at.desc&limit=1`);
    if (!list.length) return send(env, chatId, "随机失败，再点一次。");
    return sendCard(env, chatId, list[0]);
  }

  if (cmd === "/info") {
    if (!arg) return askInput(env, chatId, "info");
    const list = await sbGet(env, `select=${FIELDS}&video_id=eq.${encodeURIComponent(arg)}&limit=1`);
    if (!list.length) return send(env, chatId, "没找到这个 ID。");
    return sendCard(env, chatId, list[0]);
  }

  if (cmd === "/pending") {
    const list = await sbGet(env, `select=${FIELDS}&needs_rescrape=is.true&removed=not.is.true&order=created_at.desc&limit=10`);
    if (!list.length) return send(env, chatId, "✅ 没有待重爬的视频。");
    for (const v of list) await sendCard(env, chatId, v);
    return;
  }

  if (cmd === "/recrawl") {
    if (!arg) return askInput(env, chatId, "recrawl");
    const r = await sbPatch(env, arg, { needs_rescrape: true });
    return send(env, chatId, r.ok ? `🔁 已标记待重爬：<code>${esc(arg)}</code>` : `❌ 标记失败（${r.status}），可能是 RLS 挡住了写操作，需要填 SUPABASE_SERVICE_KEY。`);
  }

  if (cmd === "/del") {
    if (!arg) return askInput(env, chatId, "del");
    return send(env, chatId, `确定下架这条吗？\n🆔 <code>${esc(arg)}</code>`, {
      reply_markup: { inline_keyboard: [[
        { text: "✅ 确认下架", callback_data: "del:" + arg },
        { text: "❌ 取消", callback_data: "cancel" },
      ]]},
    });
  }

  if (cmd === "/video") {
    if (!arg) return askInput(env, chatId, "video");
    return handleSendVideo(env, chatId, arg);
  }

  if (cmd === "/same") {
    if (!arg) return send(env, chatId, "用法：点每条视频下面的 👤 同作者 按钮，或者 /same 视频ID");
    return handleSameAuthor(env, chatId, arg);
  }

  return send(env, chatId, "没这个命令，点下面的按钮就行。", { reply_markup: MENU_KEYBOARD });
}

const env = {
  BOT_TOKEN: Deno.env.get("BOT_TOKEN") ?? "",
  ADMIN_ID: Deno.env.get("ADMIN_ID") ?? "",
  SUPABASE_URL: Deno.env.get("SUPABASE_URL") ?? "",
  SUPABASE_ANON_KEY: Deno.env.get("SUPABASE_ANON_KEY") ?? "",
  SUPABASE_SERVICE_KEY: Deno.env.get("SUPABASE_SERVICE_KEY") ?? "",
};

Deno.serve(async (request) => {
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
    if (cq.data?.startsWith("del:")) {
      const vid = cq.data.slice(4);
      const r = await sbPatch(env, vid, { removed: true });
      await tg(env, "answerCallbackQuery", { callback_query_id: cq.id, text: r.ok ? "已下架" : "失败" });
      await send(env, chatId, r.ok ? `🗑 已下架：<code>${esc(vid)}</code>` : `❌ 下架失败（${r.status}），可能需要填 SUPABASE_SERVICE_KEY。`);
      return new Response("ok");
    }
    return new Response("ok");
  }

  const msg = update.message;
  if (!msg?.text) return new Response("ok");
  const chatId = msg.chat.id;
  if (String(chatId) !== String(env.ADMIN_ID)) {
    await send(env, chatId, "这个机器人只认 video-db 站主，不对外服务。");
    return new Response("ok");
  }
  // v1.2：用户回的是机器人追问的那句（force_reply），按追问的内容当输入，不用再打 /
  // v1.3：既不是按钮也不是指令、也不是回追问的文字，直接当搜索关键词
  let text = msg.text;
  const t = text.trim();
  const isLabelOrCmd = t.startsWith("/") || LABELS[t] || INPUT_LABELS[t];
  if (!isLabelOrCmd) {
    const rt = msg.reply_to_message?.text || "";
    if (rt.startsWith(PROMPTS.search)) text = "/search " + t;
    else if (rt.startsWith(PROMPTS.info)) text = "/info " + t;
    else if (rt.startsWith(PROMPTS.video)) text = "/video " + t;
    else if (rt.startsWith(PROMPTS.recrawl)) text = "/recrawl " + t;
    else if (rt.startsWith(PROMPTS.del)) text = "/del " + t;
    else text = "/search " + t;
  }
  try { await handleCommand(env, chatId, text); }
  catch (e) { await send(env, chatId, "❌ 出错了：" + esc(e.message || String(e))); }
  return new Response("ok");
});
