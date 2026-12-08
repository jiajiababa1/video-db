/**
 * video-db Telegram 管理机器人 — Supabase Edge Functions 版（无依赖，免费）
 *
 * 部署：Supabase Dashboard → Edge Functions → 新建 telegram-bot → 粘贴本文件
 * 关键：部署时必须关掉 JWT 验证（--no-verify-jwt，Dashboard 里选 Verify JWT 关），
 * 否则 Telegram 发来的消息没有 JWT，会被 401 挡住。
 * Secrets 在 Dashboard → Edge Functions → Manage secrets 里填：
 *   BOT_TOKEN          Telegram @BotFather 给的 token
 *   ADMIN_ID           你的 Telegram 数字 ID（给 @userinfobot 发 /start 就能看到）
 *   SUPABASE_URL       https://fejspvbckgkbmfyoxiub.supabase.co
 *   SUPABASE_ANON_KEY  网站同款 anon key（浏览器公开密钥，防线是 RLS）
 *   SUPABASE_SERVICE_KEY（可选，只有删除/改库被 RLS 挡住时才填 service_role key，
 *                          填了也只放 Worker Secret 里，绝不写进代码/聊天）
 * Webhook 地址：https://fejspvbckgkbmfyoxiub.supabase.co/functions/v1/telegram-bot
 * 浏览器打开一次下面链接（换成你的 token）就接通：
 *   https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://fejspvbckgkbmfyoxiub.supabase.co/functions/v1/telegram-bot
 * 免费额度：每月 50 万次调用；注意免费项目 7 天没人用数据库会暂停，机器人常有人用就没事。
 *
 * 只认 ADMIN_ID 一个人，别人在群里 @ 它也不会理。
 * 读库走 anon key；删/重爬默认也走 anon，RLS 挡住就自动改走 service key（如果填了）。
 */

const FIELDS = "video_id,title,author,thumbnail_url,duration,source_page,source_section,views,created_at,has_mp4,needs_rescrape,playable,video_url";
const SITE = "https://jiajiababa1.github.io/video-db/"; // 站地址按仓库 Pages 为准，如不对改这里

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
  return `🎬 <b>${esc(t)}</b>\n🆔 <code>${esc(v.video_id)}</code> · 👤 ${esc(v.author || "?")} · 👁 ${v.views ?? 0}\n📂 ${esc(v.source_section || v.source_page || "?")} · 📅 ${when} · ${v.has_mp4 ? "✅可播" : "⚠️无mp4"}${v.needs_rescrape ? " · 🔁待重爬" : ""}\n🔗 ${esc(v.video_url || SITE)}`;
}

function directMp4(v) {
  const d = v.duration || "";
  return (d.startsWith("http") && d.includes(".mp4")) ? d : null;
}
function videoKeyboard(v) {
  return { inline_keyboard: [[{ text: "📥 发视频", callback_data: "vid:" + v.video_id }]] };
}
async function sendCard(env, chatId, v) {
  return send(env, chatId, fmt(v), { reply_markup: videoKeyboard(v) });
}
async function sendVideo(env, chatId, v) {
  // 直接发原视频：只有 duration 里带 mp4 直链的才行（库里约 1566 条）。
  // hsex 那种是 m3u8 流、没有 mp4 文件，发不了，只能给链接。
  // Telegram 限制：传 URL 上限 20MB，自己上传（multipart）上限 50MB，超过只能给链接。
  const mp4 = directMp4(v);
  if (!mp4) return send(env, chatId, "这条没有可直接发的 mp4（比如 hsex 是 m3u8 流），只能发链接：\n" + fmt(v));
  let size = null;
  try {
    const h = await fetch(mp4, { method: "HEAD", redirect: "follow" });
    if (h.ok) {
      const ct = h.headers.get("content-type") || "";
      if (!ct.includes("mp4")) throw new Error("not mp4");
      const len = h.headers.get("content-length");
      if (len) size = parseInt(len, 10);
    }
  } catch (e) { /* HEAD 失败就按未知大小走下面兜底 */ }
  const caption = ((v.title || "(无标题)").slice(0, 200)) + "\n🆔 " + v.video_id;
  if (size != null && size > 50 * 1024 * 1024) {
    return send(env, chatId, "这条视频太大（超过 50MB），Telegram 发不了原文件，只能发链接：\n" + fmt(v));
  }
  if (size == null || size <= 20 * 1024 * 1024) {
    // 传 URL 让 Telegram 自己去拉，最稳
    const r = await tg(env, "sendVideo", { chat_id: chatId, video: mp4, caption, supports_streaming: true });
    if (r.ok) return;
    if (size != null) return send(env, chatId, "Telegram 拉这个视频失败了，只能发链接：\n" + fmt(v));
    // 大小未知、URL 发送失败：改走自己上传
  }
  try {
    const resp = await fetch(mp4, { redirect: "follow" });
    if (!resp.ok) throw new Error("download " + resp.status);
    const buf = await resp.arrayBuffer();
    if (buf.byteLength > 50 * 1024 * 1024) throw new Error("too big");
    const fd = new FormData();
    fd.append("chat_id", String(chatId));
    fd.append("video", new Blob([buf], { type: "video/mp4" }), "video.mp4");
    fd.append("caption", caption);
    fd.append("supports_streaming", "true");
    const up = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendVideo`, { method: "POST", body: fd });
    const uj = await up.json();
    if (uj.ok) return;
    throw new Error(uj.description || ("upload " + up.status));
  } catch (e) {
    return send(env, chatId, "这条原视频发不出来（" + esc(e.message || String(e)).slice(0, 80) + "），只能发链接：\n" + fmt(v));
  }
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
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(" ").trim();

  if (cmd === "/start" || cmd === "/help") {
    return send(env, chatId,
      "📺 <b>video-db 管理机器人</b>\n只认站主一个人。\n\n" +
      "📊 /stats — 总量 / 今日新增 / 待重爬 / 可播数\n" +
      "🆕 /latest — 最新 5 条\n" +
      "🔍 /search 关键词 — 搜标题\n" +
      "🎲 /random — 随机一条\n" +
      "ℹ️ /info 视频ID — 看详情\n" +
      "🔁 /pending — 待重爬列表（前 10）\n" +
      "🔁 /recrawl 视频ID — 标记待重爬\n" +
      "🗑 /del 视频ID — 下架（先点确认按钮才删）\n" +
      "📥 每条下面的「发视频」按钮 — 把原视频直接发到聊天里（只有带 mp4 直链的才行）\n" +
      "👁 /top — 播放量前 5");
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
    if (!arg) return send(env, chatId, "用法：/search 关键词\n例：/search 猫");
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
    if (!arg) return send(env, chatId, "用法：/info 视频ID");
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
    if (!arg) return send(env, chatId, "用法：/recrawl 视频ID");
    const r = await sbPatch(env, arg, { needs_rescrape: true });
    return send(env, chatId, r.ok ? `🔁 已标记待重爬：<code>${esc(arg)}</code>` : `❌ 标记失败（${r.status}），可能是 RLS 挡住了写操作，需要填 SUPABASE_SERVICE_KEY。`);
  }

  if (cmd === "/del") {
    if (!arg) return send(env, chatId, "用法：/del 视频ID\n删了是下架（removed=true），不是物理删除，还能恢复。");
    return send(env, chatId, `确定下架这条吗？\n🆔 <code>${esc(arg)}</code>`, {
      reply_markup: { inline_keyboard: [[
        { text: "✅ 确认下架", callback_data: "del:" + arg },
        { text: "❌ 取消", callback_data: "cancel" },
      ]]},
    });
  }

  if (cmd === "/video") {
    if (!arg) return send(env, chatId, "用法：/video 视频ID\n也可以点每条下面的 📥 发视频 按钮。");
    return handleSendVideo(env, chatId, arg);
  }

  return send(env, chatId, "没这个命令，/help 看列表。");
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
  try { await handleCommand(env, chatId, msg.text); }
  catch (e) { await send(env, chatId, "❌ 出错了：" + esc(e.message || String(e))); }
  return new Response("ok");
});
