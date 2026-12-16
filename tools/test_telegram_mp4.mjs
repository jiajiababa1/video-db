/**
 * tools/test_telegram_mp4.mjs — video-db Telegram 机器人 mp4 发送逻辑测试
 *
 * 跑法：node tools/test_telegram_mp4.mjs
 * 不用 Deno：把 index.ts 里的 Deno.serve 入口换成 export，其它代码原样加载。
 * 全程不发真实请求：fetch 被替换成本地假实现，只记录机器人调了哪些 Telegram 方法。
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";
import os from "node:os";

const HERE = path.dirname(url.fileURLToPath(import.meta.url));
const SRC = path.join(HERE, "..", "supabase", "functions", "telegram-bot", "index.ts");

function loadBot() {
  let s = fs.readFileSync(SRC, "utf8");
  const cut = s.indexOf("Deno.serve(");
  if (cut < 0) throw new Error("找不到 Deno.serve 入口");
  s = s.slice(0, cut) +
    "export { FIELDS, isMp4Url, directMp4, mp4FileName, fmt, probeMp4Size, deliverMp4, trySendVideo, sendVideo, sendCard };";
  const tmp = path.join(os.tmpdir(), "vdb-tg-bot-" + process.pid + ".mjs");
  fs.writeFileSync(tmp, "const Deno = { env: { get: () => '' } };\n" + s);
  return import(url.pathToFileURL(tmp).href);
}

// ---------- fetch 假实现 ----------
function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
}
function stubFetch({ size = null, contentRangeOk = true, tgHandlers = {}, failGet = false }) {
  const calls = [];
  globalThis.fetch = async (u, init = {}) => {
    const target = String(u);
    const method = (init.method || "GET").toUpperCase();
    const entry = { target, method, init, fields: null, tgMethod: null };
    calls.push(entry);
    if (target.includes("api.telegram.org")) {
      entry.tgMethod = target.split("/").pop();
      if (init.body instanceof FormData) {
        entry.fields = Object.fromEntries([...init.body.entries()]);
      } else {
        try { entry.fields = JSON.parse(init.body); } catch { entry.fields = null; }
      }
      const h = tgHandlers[entry.tgMethod];
      if (h) return h(entry);
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }
    if (method === "HEAD") {
      const headers = { "content-type": contentRangeOk ? "video/mp4" : "text/html" };
      if (size != null) headers["content-length"] = String(size);
      return new Response(null, { status: 200, headers });
    }
    if (failGet) return new Response("nope", { status: 500 });
    // GET 原视频：给一小段假字节
    return new Response(new Uint8Array(4096), {
      status: 200,
      headers: { "content-type": "video/mp4", "content-length": String(size ?? 4096) },
    });
  };
  return calls;
}

const env = { BOT_TOKEN: "TEST", ADMIN_ID: "1", SUPABASE_URL: "", SUPABASE_ANON_KEY: "", SUPABASE_SERVICE_KEY: "" };
const MB = 1024 * 1024;
const row = (over = {}) => ({
  video_id: "v123", title: "测试标题", author: "tester", views: 1, created_at: "2026-12-01T00:00:00Z",
  source_section: "latest", thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
  video_url: "https://monsnode.com/v123", has_mp4: true, playable: true, removed: false,
  mp4_url: "https://video.twimg.com/amplify_video/1/vid/avc1/720x1280/AAA.mp4?tag=12", duration: "", ...over,
});

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  → " + extra : "")); }
}
const sentText = (calls) => calls.filter((c) => c.tgMethod === "sendMessage").map((c) => (c.fields && c.fields.text) || "");
const mp4Link = (t) => (String(t).match(/https:\/\/\S+\.mp4\S*/i) || [])[0] || "";

const bot = await loadBot();

console.log("\n[1] 字段与 mp4 识别");
check("FIELDS 里包含 mp4_url", bot.FIELDS.split(",").includes("mp4_url"), bot.FIELDS);
check("带查询串的 .mp4 算视频", bot.isMp4Url("https://video.twimg.com/a/b.mp4?tag=12"));
check("纯 .mp4 算视频", bot.isMp4Url("https://video.twimg.com/a/b.mp4"));
check("站内页链接不算视频", !bot.isMp4Url("https://monsnode.com/v123"));
check("m3u8 不算视频", !bot.isMp4Url("https://cdn.example.com/index.m3u8"));
check("裸时长不算视频", !bot.isMp4Url("00:12"));
check("mp4_url 优先于 duration",
  bot.directMp4(row({ mp4_url: "https://video.twimg.com/x/a.mp4", duration: "https://video.twimg.com/y/b.mp4" })) === "https://video.twimg.com/x/a.mp4");
check("mp4_url 为空时回退 duration",
  bot.directMp4(row({ mp4_url: "", duration: "https://video.twimg.com/y/b.mp4?tag=16" })) === "https://video.twimg.com/y/b.mp4?tag=16");
check("两个都没有就返回 null", bot.directMp4(row({ mp4_url: "", duration: "00:12" })) === null);
check("上传文件名以 .mp4 结尾", bot.mp4FileName(row(), "https://x/a.mp4").endsWith(".mp4"));
check("卡片文案给的是 .mp4 链接，不是站内页链接",
  mp4Link(bot.fmt(row())).endsWith("AAA.mp4?tag=12") && !bot.fmt(row()).includes("monsnode.com"),
  bot.fmt(row()));

console.log("\n[2] 小文件（≤5MB）走外链直发");
{
  const calls = stubFetch({ size: 3 * MB });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  const sv = calls.filter((c) => c.tgMethod === "sendVideo");
  check("发了 sendVideo", r.ok && sv.length === 1, JSON.stringify(r));
  check("用 URL 直发（没自己下载）", sv[0] && sv[0].fields && /https:\/\/.*\.mp4/.test(sv[0].fields.video) && sv[0].method === "POST" && !(sv[0].init.body instanceof FormData));
  check("没有下载请求", calls.filter((c) => c.method === "GET").length === 0);
}

console.log("\n[3] 中文件（5~50MB，最常见的翻车区间）→ 自己上传，不再退回链接");
{
  const calls = stubFetch({ size: 17 * MB });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  check("最终 ok", r.ok && r.via === "sendVideo", JSON.stringify(r));
  check("没有用 sendVideo 的 URL 形式（超 5MB 不该让 TG 去拉）",
    !calls.some((c) => c.tgMethod === "sendVideo" && !(c.init.body instanceof FormData)));
  const up = calls.find((c) => c.tgMethod === "sendVideo" && c.init.body instanceof FormData);
  check("multipart 上传了 video 文件", !!up && up.fields.video && String(up.fields.video.name).endsWith(".mp4"),
    up && Object.keys(up.fields).join(","));
}

console.log("\n[4] Telegram 按视频校验失败 → 同一份文件改 sendDocument 再试");
{
  const calls = stubFetch({
    size: 17 * MB,
    tgHandlers: { sendVideo: () => jsonResponse({ ok: false, description: "Invalid MP4 H.264 format" }) },
  });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  check("sendDocument 兜底成功", r.ok && r.via === "sendDocument", JSON.stringify(r));
  const doc = calls.find((c) => c.tgMethod === "sendDocument");
  check("document 文件名也是 .mp4", !!doc && String(doc.fields.document.name || "").endsWith(".mp4"),
    doc && JSON.stringify(Object.keys(doc.fields)));
  check("sendDocument 走的是 multipart（复用同一份字节）", !!doc && doc.init.body instanceof FormData);
}

console.log("\n[5] 外链直发失败（Telegram 拉不到）→ 也要自己上传，而不是发链接");
{
  const calls = stubFetch({
    size: 2 * MB,
    // 只让「传 URL 让 Telegram 自己拉」这一种失败，multipart 上传照样成功
    tgHandlers: { sendVideo: (e) => (e.init.body instanceof FormData
      ? jsonResponse({ ok: true, result: { message_id: 2 } })
      : jsonResponse({ ok: false, description: "REACH_TIMEOUT" })) },
  });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  check("失败后转成自己上传并发成功", r.ok && r.via === "sendVideo", JSON.stringify(r));
  check("先试过 URL 直发", calls.some((c) => c.tgMethod === "sendVideo" && !(c.init.body instanceof FormData)));
  check("再试了 multipart 上传", calls.some((c) => c.tgMethod === "sendVideo" && c.init.body instanceof FormData));
  check("确实下载了原文件", calls.some((c) => c.method === "GET" && !c.target.includes("api.telegram.org")));
}

console.log("\n[6] 超过 50MB：发不了本体，但给的必须是 .mp4 直链");
{
  const calls = stubFetch({ size: 74 * MB });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  check("判定为超大", !r.ok && /50MB/.test(r.reason || ""), JSON.stringify(r));
  await bot.sendVideo(env, 1, row());
  const txt = sentText(calls).join("\n");
  check("兜底文案里带 .mp4 直链", mp4Link(txt).includes(".mp4"), txt);
  check("兜底文案里没有站内页链接", !txt.includes("monsnode.com"), txt);
}

console.log("\n[7] 根本没有 mp4 直链（m3u8 之类）→ 说清楚并给页面链接");
{
  const calls = stubFetch({ size: null });
  const noMp4 = row({ mp4_url: "", duration: "00:12" });
  const r = await bot.deliverMp4(env, 1, noMp4, "cap", null);
  check("直接判 no_mp4", !r.ok && r.reason === "no_mp4", JSON.stringify(r));
  await bot.sendVideo(env, 1, noMp4);
  check("说明文字提到没有 .mp4 直链", /没有 \.mp4 直链/.test(sentText(calls).join("\n")), sentText(calls).join("\n"));
}

console.log("\n[8] 下载原视频失败 → 不发半截文件，退回 .mp4 链接");
{
  const calls = stubFetch({ size: 17 * MB, failGet: true });
  const r = await bot.deliverMp4(env, 1, row(), "cap", null);
  check("ok=false 且提示下载失败", !r.ok && /下载/.test(r.reason || ""), JSON.stringify(r));
  check("没有调 sendVideo/sendDocument", !calls.some((c) => c.tgMethod === "sendVideo" || c.tgMethod === "sendDocument"));
  await bot.sendVideo(env, 1, row());
  check("用户拿到 .mp4 链接", mp4Link(sentText(calls).join("\n")).includes(".mp4"));
}

console.log("\n[9] 随机/列表卡片：能发就发视频，发不了才发封面卡片");
{
  const calls = stubFetch({ size: 17 * MB });
  await bot.sendCard(env, 1, row());
  check("sendCard 发出了真视频", calls.some((c) => c.tgMethod === "sendVideo"));
  check("没有再补一张封面卡片", !calls.some((c) => c.tgMethod === "sendPhoto"));

  const calls2 = stubFetch({ size: 99 * MB });
  await bot.sendCard(env, 1, row());
  check("超大时退回带 .mp4 链接的卡片", calls2.some((c) => c.tgMethod === "sendPhoto") &&
    mp4Link((calls2.find((c) => c.tgMethod === "sendPhoto") || {}).fields?.caption || "").includes(".mp4"));

  const calls3 = stubFetch({ size: null });
  await bot.sendCard(env, 1, row({ mp4_url: "", duration: "00:12" }));
  check("无 mp4 时卡片仍是封面+页面链接", calls3.some((c) => c.tgMethod === "sendPhoto"));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
