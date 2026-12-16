// v1.6 转发入库 + 安全过滤 + webhook 路由 回归测试：node tools/test_ingest.mjs
// 全部打桩：不发真实请求、不访问任何真实频道、不碰真实数据库。
import fs from "node:fs";
const SRC = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const SERVE = "Deno.serve((request) => handleUpdate(request));";
if (!SRC.includes(SERVE)) throw new Error("找不到 Deno.serve 入口");
const ENVS = {
  BOT_TOKEN: "123:ABC", ADMIN_ID: "777", SUPABASE_URL: "https://sb.test",
  SUPABASE_ANON_KEY: "anonk", SUPABASE_SERVICE_KEY: "svck",
  BOT_USERNAME: "videodb_admin_bot", INGEST_CLEAN: "1",
};
let CAPTURED = null;
globalThis.Deno = {
  env: { get: (k) => (ENVS[k] === undefined ? "" : ENVS[k]) },
  serve: (cb) => { CAPTURED = cb; },
};
const EXPORTS = "\nexport { handleUpdate, parseTmeLink, pickVideoFile, isAdult, filterAdult, SAFE_QS, ingestTgFile, ingestTmeLink, ingestMp4Link, handleCommand, checkBucket, BUCKET, TG_FILE_MAX, fmtDur, chatLabel, isMp4Link, publicUrl, scrub, sbInsertVideo };\n";
const body = SRC + EXPORTS; // 保留 Deno.serve 入口，让桩抓到 handler
const mod = await import("data:text/javascript;base64," + Buffer.from(body, "utf8").toString("base64"));
const { handleUpdate, parseTmeLink, pickVideoFile, isAdult, filterAdult, SAFE_QS, ingestTgFile, ingestTmeLink,
  ingestMp4Link, handleCommand, checkBucket, TG_FILE_MAX, fmtDur, chatLabel, isMp4Link, publicUrl, scrub } = mod;

// ---------------- 桩数据 ----------------
const MB = 1024 * 1024;
const env = { BOT_TOKEN: "123:ABC", ADMIN_ID: "777", SUPABASE_URL: "https://sb.test",
  SUPABASE_ANON_KEY: "anonk", SUPABASE_SERVICE_KEY: "svck", BOT_USERNAME: "videodb_admin_bot", INGEST_CLEAN: "1" };
const MP4 = "https://cdn.test/a/b/1280x720/x.mp4?tag=16";
const NEWMP4 = "https://cdn.test/new/640x360/fresh.mp4?tag=2";
let DB = [
  { video_id: "v0001", title: "小猫", author: "甲", source_section: "home", playable: true, has_mp4: true, removed: false, mp4_url: MP4, duration: "0:12", views: "1.2万", thumbnail_url: "https://t.test/thumb.jpg", video_url: "https://site.test/v0001", created_at: "2026-12-17T10:00:00Z", id: 1 },
  { video_id: "hx_1266232", title: "露骨", author: "丁", source_section: "hsex", playable: true, has_mp4: true, removed: false, mp4_url: "https://cdn.hdcdn.store/a/index.m3u8", duration: "https://cdn.hdcdn.store/x/index.m3u8", views: "9", thumbnail_url: "", created_at: "2026-12-17T09:00:00Z", id: 2 },
  { video_id: "v0002", title: "露骨标题", author: "乙", source_section: "home", playable: true, has_mp4: true, removed: false, mp4_url: "https://hsex.men/direct/a.mp4", duration: "", views: "", thumbnail_url: "", created_at: "2026-12-17T08:00:00Z", id: 3 },
];
let nextId = 100;
const calls = { tg: [], storage: [], files: [], inserted: [] };
let bucketInfo = { name: "uploads", public: true, file_size_limit: 50 * MB };
let storageStatus = 200, insertStatus = 201, getFileOverride = null, forwardOverride = null, headSize = 3 * MB;

function reset() {
  calls.tg = []; calls.storage = []; calls.files = []; calls.inserted = [];
  bucketInfo = { name: "uploads", public: true, file_size_limit: 50 * MB };
  storageStatus = 200; insertStatus = 201; getFileOverride = null; forwardOverride = null; headSize = 3 * MB;
  DB = DB.slice(0, 3).map((r) => ({ ...r }));
}
const lastMsg = () => { const s = calls.tg.filter((c) => c.m === "sendMessage"); return s.length ? s[s.length - 1].b.text : ""; };

globalThis.fetch = async (url, opt = {}) => {
  const u = String(url), method = (opt.method || "GET").toUpperCase();
  const J = (o, st = 200, h = {}) => ({ ok: st < 400, status: st, headers: { get: (k) => h[k] || h[k.toLowerCase()] || null }, json: async () => o, text: async () => JSON.stringify(o) });
  if (u.startsWith("https://api.telegram.org/bot")) {
    const m = u.split("/").pop(); const body = JSON.parse(opt.body || "{}"); calls.tg.push({ m, b: body });
    if (m === "getMe") return J({ ok: true, result: { id: 9, username: "videodb_admin_bot", can_join_groups: true } });
    if (m === "getWebhookInfo") return J({ ok: true, result: { url: "https://sb.test/functions/v1/telegram-bot", pending_action_count: 0 } });
    if (m === "setMyCommands" || m === "deleteMessage" || m === "answerCallbackQuery") return J({ ok: true });
    if (m === "getFile") {
      if (getFileOverride) return J(getFileOverride);
      return J({ ok: true, result: { file_path: "videos/file_" + body.file_id + ".mp4", file_size: 3 * MB } });
    }
    if (m === "forwardMessage") {
      if (forwardOverride) return J(forwardOverride);
      return J({ ok: true, result: { message_id: 555, chat: { id: 777 }, video: { file_id: "FID_CH", file_unique_id: "UQ_CH", duration: 33, thumbnail: { file_id: "TH_CH", file_unique_id: "UQ_TH" } }, caption: "频道来的 @somechan 好看" } });
    }
    return J({ ok: true, result: { message_id: 901 } });
  }
  if (u.startsWith("https://api.telegram.org/file/bot")) {
    calls.files.push(u);
    const sz = /file_TH/.test(u) ? 500 * 1024 : 3 * MB; // 封面小一些
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(sz).buffer };
  }
  if (u.includes("/storage/v1/bucket/")) return storageStatus === 200 ? J(bucketInfo) : J({ error: "not found" }, storageStatus);
  if (u.includes("/storage/v1/object/")) {
    calls.storage.push({ u, method, body: opt.body, mime: (opt.headers || {})["Content-Type"] });
    if (storageStatus !== 200) return J({ error: "Bucket not found" }, storageStatus);
    return J({ Key: "x", Id: "y" }, 200);
  }
  if (u.includes("/rest/v1/videos")) {
    if (method === "POST") { const row = JSON.parse(opt.body); calls.inserted.push(row);
      if (insertStatus === 409) return J({ code: "23505", message: "duplicate key" }, 409);
      if (insertStatus === 403) return J({ message: "row-level security" }, 403);
      row.id = nextId++; DB.push(row); return J([row], 201); }
    const q = new URL(u).searchParams; const vids = DB.filter((r) => {
      const id = q.get("video_id"), mp4 = q.get("mp4_url"), sec = q.get("source_section");
      if (id && id.startsWith("eq.") && r.video_id !== id.slice(3)) return false;
      if (mp4 && mp4.startsWith("eq.") && r.mp4_url !== mp4.slice(3)) return false;
      if (sec === "eq.upload" && r.source_section !== "upload") return false;
      return true;
    }).map((r) => Object.fromEntries((q.get("select") || "*").split(",").map((c) => [c, r[c] === undefined ? "" : r[c]])));
    return J(vids, 200, { "content-range": `0-${Math.max(0, vids.length - 1)}/${DB.length}` });
  }
  if (u.includes("/rest/v1/rpc/")) return J([{ video_id: "v0001" }]);
  if (/\.(mp4|m3u8)/.test(u)) {
    if (/hsex|hdcdn/.test(u)) return J({ message: "adult" }, 200, { "content-type": "text/html" });
    if (method === "HEAD") return { ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(headSize) : k.toLowerCase() === "content-type" ? "video/mp4" : null) } };
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(headSize > 40 * MB ? 41 * MB : 2 * MB).buffer, headers: { get: () => "video/mp4" } };
  }
  throw new Error("unstubbed " + u);
};
let pass = 0, fail = 0;
const ck = (c, n, d) => { c ? (pass++, console.log("  ✓ " + n)) : (fail++, console.log(`  ✗ ${n}${d ? " → " + String(d).replace(/https?:\/\/\S+/g, "[url]").slice(0, 110) : ""}`)); };

// ---------- 1. t.me 链接解析 ----------
console.log("[1] parseTmeLink");
const p1 = parseTmeLink("看下 https://t.me/c/1524782572/22096 这个");
ck(p1 && p1.chatId === "-1001524782572" && p1.messageId === 22096 && p1.kind === "private", "私有频道补 -100 前缀", JSON.stringify(p1));
ck(p1.link === "https://t.me/c/1524782572/22096", "原链接留着当来源", p1.link);
ck(chatLabel(p1.chatId).includes("1524782572"), "私有频道显示内部 id", chatLabel(p1.chatId));
const p2 = parseTmeLink("https://t.me/c/1524782572/55/22096");
ck(p2.messageId === 22096, "话题形式取最后一段", JSON.stringify(p2));
const p3 = parseTmeLink("https://t.me/s/hao123movies/1234");
ck(p3.chatId === "@hao123movies" && p3.messageId === 1234, "公开频道 s/ 预览页", JSON.stringify(p3));
const p4 = parseTmeLink("https://t.me/somechan/12/34");
ck(p4.chatId === "@somechan" && p4.messageId === 12, "bubble 形式取消息号", JSON.stringify(p4));
ck(parseTmeLink("https://t.me/+AbCdEf123").bad !== undefined, "邀请链接 → 说明要消息号", JSON.stringify(parseTmeLink("https://t.me/+AbCdEf123")));
ck(parseTmeLink("https://t.me/c/1524782572").bad !== undefined, "少了消息号 → 报错", JSON.stringify(parseTmeLink("https://t.me/c/1524782572")));
ck(parseTmeLink("HTTPS://telegram.me/abc123/9?single").messageId === 9, "大写/telegram.me/带 query", JSON.stringify(parseTmeLink("HTTPS://telegram.me/abc123/9?single")));
ck(parseTmeLink("https://t.me/onsen/duanzi") === null || parseTmeLink("https://t.me/onsen/duanzi").bad !== undefined, "非消息号链接不猜", JSON.stringify(parseTmeLink("https://t.me/onsen/duanzi")));
ck(parseTmeLink("没有链接") === null, "普通文本不是 t.me 链接");
// ---------- 2. 挑文件 ----------
console.log("[2] pickVideoFile");
ck(pickVideoFile({ video: { file_id: "A", file_unique_id: "UA" } }).file_unique_id === "UA", "视频消息");
ck(pickVideoFile({ document: { file_id: "B", file_unique_id: "UB", file_name: "a.mp4" } }) !== null, "按文件发的 mp4");
ck(pickVideoFile({ document: { file_id: "B", file_unique_id: "UB", file_name: "a.pdf" } }) === null, "pdf 不当视频");
ck(pickVideoFile({ photo: [] }) === null, "图片不入库");
ck(fmtDur(33) === "0:33" && fmtDur(75) === "1:15", "时长格式化");
// ---------- 3. 露骨过滤（回归）----------
console.log("[3] 安全过滤");
ck(SAFE_QS === "source_section=not.like.*hsex*&video_id=not.like.hx_*", "查询层 SAFE_QS 不变", SAFE_QS);
ck(isAdult(DB[1]) && isAdult(DB[2]), "板块/hx_ 前缀/来源域名都能识别");
ck(!isAdult({ video_id: "tg_UQ1", source_section: "upload", mp4_url: publicUrl(env, "tg/tg_UQ1.mp4") }), "入库条目不算露骨");
ck(filterAdult(DB).length === 1, "列表过滤掉两条");
// ---------- 4. 直接发视频入库 ----------
console.log("[4] 转发视频文件入库");
reset();
await ingestTgFile(env, 777, { file_id: "FID1", file_unique_id: "UQAAA", file_size: 3 * MB, duration: 25, caption: "好看 @origin_ch", thumb: { file_id: "TH1" } }, {});
ck(lastMsg().includes("已入库"), "回执说已入库", lastMsg());
ck(calls.storage.some((c) => c.u.includes("/storage/v1/object/uploads/tg/tg_UQAAA.mp4")), "存到桶的 .mp4 路径", JSON.stringify(calls.storage.map((c) => c.u)));
ck(calls.storage.every((c) => !String(c.u).includes(env.BOT_TOKEN)), "上传地址不含 bot 密钥");
ck(calls.inserted[0] && calls.inserted[0].video_id === "tg_UQAAA" && calls.inserted[0].source_section === "upload", "video_id=tg_<unique_id>，板块 upload", JSON.stringify(calls.inserted[0] || {}).slice(0, 80));
ck(String(calls.inserted[0].mp4_url).endsWith("/tg/tg_UQAAA.mp4"), "mp4_url 以 .mp4 结尾", calls.inserted[0].mp4_url);
ck(calls.inserted[0].playable === true && calls.inserted[0].has_mp4 === true, "标记可播");
ck(calls.inserted[0].duration === "0:25", "时长写入", calls.inserted[0].duration);
ck(calls.inserted[0].thumbnail_url.includes(".jpg"), "封面也传了", calls.inserted[0].thumbnail_url);
ck(lastMsg().includes("mp4 直链"), "回执带直链文案", lastMsg());
ck(calls.storage.filter((c) => c.mime === "video/mp4").length === 1, "mime 正确");
// ---------- 5. 去重 / 超限 / 失败 ----------
console.log("[5] 去重、上限、失败处理");
reset();
DB.push({ video_id: "tg_UQOLD", mp4_url: "https://sb.test/storage/v1/object/public/uploads/tg/tg_UQOLD.mp4", source_section: "upload", playable: true });
await ingestTgFile(env, 777, { file_id: "FID2", file_unique_id: "UQOLD", file_size: 1 * MB }, {});
ck(lastMsg().includes("已经在库里"), "重复文件不二次入库", lastMsg());
ck(calls.storage.length === 0 && calls.inserted.length === 0, "重复时不传不插");
reset();
await ingestTgFile(env, 777, { file_id: "FID3", file_unique_id: "UQBIG", file_size: TG_FILE_MAX + 1 }, {});
ck(lastMsg().includes("20MB"), "超 20MB 直说上限", lastMsg());
ck(calls.files.length === 0, "超限时不去下载");
reset();
getFileOverride = { ok: false, description: "Bad Request: file id invalid" };
await ingestTgFile(env, 777, { file_id: "FID4", file_unique_id: "UQX", file_size: 1 * MB }, {});
ck(lastMsg().includes("getFile 失败"), "getFile 失败如实回", lastMsg());
reset();
storageStatus = 400;
await ingestTgFile(env, 777, { file_id: "FID5", file_unique_id: "UQY", file_size: 1 * MB }, {});
ck(lastMsg().includes("uploads") && lastMsg().includes("没入库"), "桶报错 → 说明没入库", lastMsg());
reset();
insertStatus = 409;
await ingestTgFile(env, 777, { file_id: "FID6", file_unique_id: "UQZ", file_size: 1 * MB }, {});
ck(lastMsg().includes("409"), "insert 409 回显状态码", lastMsg());
reset();
const noSvc = { ...env, SUPABASE_SERVICE_KEY: "" };
insertStatus = 403;
await ingestTgFile(noSvc, 777, { file_id: "FID7", file_unique_id: "UQW", file_size: 1 * MB }, {});
ck(/service_role|RLS/.test(lastMsg()), "没配 service key → 指出 RLS", lastMsg());
ck(scrub(env, "url https://api.telegram.org/file/bot123:ABC/videos/a.mp4 boom").includes("***") && !scrub(env, "t=" + env.BOT_TOKEN).includes("ABC"), "错误文本抹掉密钥");
// ---------- 6. t.me 链接入库 ----------
console.log("[6] t.me 链接入库");
reset();
await ingestTmeLink(env, 777, parseTmeLink("https://t.me/c/1524782572/22096"));
const fw = calls.tg.find((c) => c.m === "forwardMessage");
ck(fw && fw.b.from_chat_id === "-1001524782572" && fw.b.message_id === 22096, "私有链接用 forwardMessage 定位消息", JSON.stringify(fw && fw.b));
ck(calls.inserted[0] && calls.inserted[0].video_id === "tg_UQ_CH", "转发回来的文件走同一条入库", JSON.stringify(calls.inserted[0] || {}).slice(0, 60));
ck(calls.inserted[0].source_page === "https://t.me/c/1524782572/22096", "来源记下 t.me 链接", calls.inserted[0].source_page);
ck(calls.inserted[0].duration === "0:33", "频道视频时长带上", calls.inserted[0].duration);
ck(calls.tg.some((c) => c.m === "deleteMessage" && c.b.message_id === 555), "转发镜像消息清理掉");
reset();
forwardOverride = { ok: false, error_code: 400, description: "Bad Request: Forbidden: bot is not a member of the chat" };
await ingestTmeLink(env, 777, parseTmeLink("https://t.me/c/1524782572/22096"));
ck(/加为频道成员|不是那个频道/.test(lastMsg()), "无权限 → 教用户把 bot 加进频道", lastMsg());
ck(lastMsg().includes("videodb_admin_bot"), "回执写明要加哪个 bot", lastMsg());
ck(calls.files.length === 0 && calls.inserted.length === 0, "无权限时不落任何数据");
reset();
forwardOverride = { ok: true, result: { message_id: 556, text: "这只是文字" } };
await ingestTmeLink(env, 777, parseTmeLink("https://t.me/abc12345/9"));
ck(lastMsg().includes("没有 mp4 视频文件"), "链接指向的文字消息 → 如实回", lastMsg());
ck(calls.tg.some((c) => c.m === "deleteMessage"), "文字镜像也删掉");
reset();
forwardOverride = { ok: true, result: { message_id: 557, video: { file_id: "F", file_unique_id: "UQDUP", duration: 5 } } };
DB.push({ video_id: "tg_UQDUP", source_section: "upload", mp4_url: "x", playable: true });
await ingestTmeLink(env, 777, parseTmeLink("https://t.me/abc12345/10"));
ck(lastMsg().includes("已经在库里"), "链接来的文件也去重", lastMsg());
// ---------- 7. mp4 直链入库 ----------
console.log("[7] mp4 直链入库");
reset();
await handleCommand(env, 777, "/import " + NEWMP4);
ck(calls.inserted[0] && calls.inserted[0].video_id.startsWith("ex_"), "直链用 ex_ + 哈希做 id", JSON.stringify(calls.inserted[0] || {}).slice(0, 60));
ck(calls.inserted[0].source_page === NEWMP4 && calls.inserted[0].mp4_url.endsWith(".mp4"), "来源/直链字段", calls.inserted[0].mp4_url);
reset();
headSize = 60 * MB;
await handleCommand(env, 777, "/import " + NEWMP4);
ck(lastMsg().includes("40MB"), "直链超 40MB 不入库", lastMsg());
ck(calls.storage.length === 0, "超限时不传桶");
reset();
const dupUrl = DB[0].mp4_url;
await handleCommand(env, 777, "/import " + dupUrl);
ck(lastMsg().includes("已经入库"), "同一直链去重", lastMsg());
reset();
await handleCommand(env, 777, "/import https://t.me/c/1524782572/22096");
ck(calls.tg.some((c) => c.m === "forwardMessage"), "/import 认 t.me 链接");
reset();
await handleCommand(env, 777, "/import https://jiajiababa1.github.io/video-db/v0001.html");
ck(lastMsg().includes(".mp4 直链"), "非 mp4 直链拒收", lastMsg());
ck(isMp4Link("看这个 " + MP4) === MP4 && !isMp4Link("https://a/x.m3u8"), "isMp4Link 只认 .mp4");
// ---------- 8. 自检 / 命令入口 ----------
console.log("[8] 自检与入口");
reset();
await handleCommand(env, 777, "/bucket");
ck(lastMsg().includes("公开读"), "/bucket 报桶状态", lastMsg());
storageStatus = 404;
await handleCommand(env, 777, "/bucket");
ck(lastMsg().includes("不存在"), "桶缺失给出建桶指引", lastMsg());
storageStatus = 200; bucketInfo = { ...bucketInfo, public: false };
ck((await checkBucket(env)).includes("私有"), "私有桶提示直链打不开");
bucketInfo = { ...bucketInfo, public: true };
reset();
await handleCommand(env, 777, "/save");
ck(lastMsg().includes("t.me/c/1524782572/22096"), "/save 给三种输入示例", lastMsg());
reset();
DB.push({ video_id: "tg_MINE", source_section: "upload", mp4_url: "https://sb.test/x/tg_MINE.mp4", playable: true, removed: false, title: "我传的", author: "站主上传", duration: "0:09", views: "", thumbnail_url: "", created_at: "2026-12-17T11:00:00Z", id: 4 });
await handleCommand(env, 777, "/mine");
ck(lastMsg().includes("tg_MINE"), "/mine 列出入库条目", lastMsg());
await handleCommand(env, 777, "/status");
ck(lastMsg().includes("写库 service ✅") && lastMsg().includes("公开读"), "/status 含写权限+桶", lastMsg());
ck(!calls.tg.some((c) => c.m === "sendMessage" && JSON.stringify(c.b).includes("svck")), "回执绝不打印密钥");
// 库里的露骨条目不会被发出去
reset();
await handleCommand(env, 777, "/video hx_1266232");
ck(/🚫|不发/.test(lastMsg()) && !calls.files.length, "露骨 id 明确拒发", lastMsg());
// ---------- 9. webhook 端到端（打桩）----------
console.log("[9] webhook 端到端");
ck(typeof CAPTURED === "function", "Deno.serve 入口被抓到");
const upd = (o) => ({ json: async () => o });
const postMsg = (message) => handleUpdate({ method: "POST", json: async () => ({ update_id: 1, message }) });
reset();
await postMsg({ chat: { id: 777 }, message_id: 10, video: { file_id: "WV1", file_unique_id: "UQWV1", duration: 18, file_size: 2 * MB }, caption: "转发的 @srcch" });
ck(calls.inserted.length === 1 && calls.inserted[0].video_id === "tg_UQWV1", "直接转发视频 → 自动入库", JSON.stringify(calls.inserted[0] || {}).slice(0, 70));
ck(calls.inserted[0].source_section === "upload" && /\.(mp4)$/.test(calls.inserted[0].mp4_url), "入库行 mp4_url 以 .mp4 结尾", calls.inserted[0].mp4_url);
ck(String(calls.inserted[0].author).length > 0, "作者字段有值（caption 里的 @ 或站主上传）", calls.inserted[0].author);
reset();
await postMsg({ chat: { id: 777 }, message_id: 11, document: { file_id: "WD1", file_unique_id: "UQWD1", file_name: "clip.mp4", mime_type: "video/mp4", file_size: 2 * MB } });
ck(calls.inserted.length === 1 && calls.inserted[0].video_id === "tg_UQWD1", "按文件发来的 mp4 也入库", JSON.stringify(calls.inserted[0] || {}).slice(0, 60));
reset();
await postMsg({ chat: { id: 777 }, message_id: 12, document: { file_id: "WD2", file_unique_id: "UQWD2", file_name: "说明.pdf", mime_type: "application/pdf" } });
ck(calls.inserted.length === 0 && calls.tg.length === 0, "非视频文件不理", JSON.stringify(calls.tg[0] || {}));
reset();
await postMsg({ chat: { id: 777 }, message_id: 13, text: "https://t.me/c/1524782572/22096" });
ck(calls.tg.some((c) => c.m === "forwardMessage" && c.b.from_chat_id === "-1001524782572" && c.b.message_id === 22096), "发 t.me 链接 → 自动走 /import 入库", JSON.stringify(calls.tg.map((c) => c.m)));
ck(calls.inserted.length === 1 && calls.inserted[0].source_page === "https://t.me/c/1524782572/22096", "链接来源入库成功", JSON.stringify(calls.inserted[0] || {}).slice(0, 90));
reset();
forwardOverride = { ok: false, error_code: 400, description: "Bad Request: Forbidden: bot is not a member of the chat" };
await postMsg({ chat: { id: 777 }, message_id: 14, text: "https://t.me/c/1524782572/22096" });
ck(/加为频道成员|不是那个频道/.test(lastMsg()), "无权限时教用户加 bot", lastMsg());
ck(calls.inserted.length === 0, "无权限没写库");
reset();
forwardOverride = { ok: true, result: { message_id: 560, video: { file_id: "FV", file_unique_id: "hx_9999", file_size: 2 * MB } } };
await postMsg({ chat: { id: 777 }, message_id: 15, text: "https://t.me/abc12345/77" });
ck(calls.inserted.length === 1, "链接来的文件入库（内容层面不做露骨判断）");
forwardOverride = null;
reset();
await postMsg({ chat: { id: 888 }, message_id: 16, video: { file_id: "X", file_unique_id: "XX", file_size: 1 * MB } });
ck(calls.inserted.length === 0 && !calls.tg.some((c) => c.m === "sendMessage" && String(c.b.chat_id) === "888"), "别人的视频不入库（只认站主）", JSON.stringify(calls.tg));
reset();
await postMsg({ chat: { id: 777 }, message_id: 17, reply_to_message: { text: ENVS ? "📤 把要入库的东西直接发我，三种都认：" : "" }, video: { file_id: "WV3", file_unique_id: "UQWV3", file_size: 2 * MB } });
ck(calls.inserted.length === 1 && calls.inserted[0].video_id === "tg_UQWV3", "回追问时发视频照样入库");
reset();
await postMsg({ chat: { id: 777 }, message_id: 18, text: "/save" });
ck(/视频文件|t\.me/.test(lastMsg()), "/save 讲解三种输入", lastMsg());
reset();
await postMsg({ chat: { id: 777 }, message_id: 19, text: "https://t.me/+InvITeLink" });
ck(/邀请链接|消息号/.test(lastMsg()), "邀请链接给明确提示", lastMsg());
reset();
await postMsg({ method: "GET" });
const allText = JSON.stringify(calls.tg) + JSON.stringify(calls.storage) + JSON.stringify(calls.files);
ck(!allText.includes(ENVS.BOT_TOKEN) || !allText.includes("123:ABC"), "任何外发内容里不出现 bot 密钥");
ck(!JSON.stringify(calls.inserted).includes("svck"), "入库行里没有密钥");

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
