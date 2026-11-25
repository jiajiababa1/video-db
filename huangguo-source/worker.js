// 黄果短剧 (huangguoai.com) -> 苹果CMS V10 标准源适配层 (Cloudflare Worker 版)
// 与 server.py 同一套逻辑: 列表/搜索/详情转 MacCMS 格式, 播放地址点播时现抓。
// 部署: Cloudflare 后台 Workers -> Create -> 粘贴本文件 -> Deploy, 得到
// https://<名字>.<子域>.workers.dev 就是源基址, 源地址填:
// https://<名字>.<子域>.workers.dev/api.php/provide/vod/
const UPSTREAM = "https://huangguoai.com";
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15";
const PLAY_FROM = "hgm3u8";
const CLASSES = [{ type_id: 1, type_pid: 0, type_name: "黄果短剧" }];

async function hgGet(path) {
  const r = await fetch(UPSTREAM + path, { headers: { "User-Agent": UA } });
  return r.json();
}

async function hgPlayback(vid, ep) {
  try {
    const r = await fetch(`${UPSTREAM}/api/videos/${vid}/episodes/${ep}/playback`, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/json",
        Referer: `${UPSTREAM}/video/${vid}/`,
      },
      body: "{}",
    });
    const d = await r.json();
    const s = (d.data && d.data.streams) || {};
    return s.main || s.hevc || "";
  } catch (e) {
    return "";
  }
}

function fmtDur(sec) {
  const s = parseInt(parseFloat(sec));
  if (!s) return "";
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function resolverUrl(base, vid, count) {
  const parts = [];
  for (let ep = 1; ep <= (count || 0); ep++) parts.push(`第${ep}集$${base}/play/${vid}/${ep}`);
  return parts.join("#");
}

function toVod(it, playUrl) {
  const total = it.total_episodes || it.episode_count || 0;
  const vod = {
    vod_id: it.id,
    vod_name: it.title || "",
    type_id: 1,
    type_name: "黄果短剧",
    vod_pic: it.cover || "",
    vod_actor: (it.author && it.author.name) || "",
    vod_director: "",
    vod_remarks: total ? (it.is_finished ? `全${total}集` : `更新至第${total}集`) : "",
    vod_year: (it.created_at || "").slice(0, 4),
    vod_area: "中国",
    vod_lang: "国语",
    vod_class: (it.tags || []).join(","),
    vod_score: String(it.score || ""),
    vod_duration: fmtDur(it.duration),
    vod_time: it.created_at || "",
    vod_content: (it.description || "").trim(),
    vod_play_from: PLAY_FROM,
    vod_play_server: "",
    vod_play_note: "",
  };
  if (playUrl) vod.vod_play_url = playUrl;
  return vod;
}

async function detailVod(vid, base) {
  const d = await hgGet(`/api/videos/${vid}`);
  const data = d.data || {};
  if (!data || !data.id) return null;
  const eps = data.episodes || [];
  let epNums = eps.map((e, i) => e.ep_num || i + 1);
  if (!epNums.length) {
    const n = data.total_episodes || data.episode_count || 0;
    epNums = Array.from({ length: n }, (_, i) => i + 1);
  }
  const urls = await Promise.all(epNums.map((ep) => hgPlayback(vid, ep)));
  const parts = epNums.map((ep, i) => (urls[i] ? `第${ep}集$${urls[i]}` : "")).filter(Boolean);
  return toVod(data, parts.join("#"));
}

async function handleVod(u, base) {
  const q = u.searchParams;
  const ac = q.get("ac") || "list";
  const pg = Math.max(1, parseInt(q.get("pg") || "1"));
  const size = Math.min(100, Math.max(1, parseInt(q.get("pagesize") || "20")));
  const wd = (q.get("wd") || "").trim();
  const ids = (q.get("ids") || "").trim();

  if (ac === "detail" && ids) {
    const vods = [];
    for (const raw of ids.split(",")) {
      const vid = parseInt(raw);
      if (vid) {
        const v = await detailVod(vid, base);
        if (v) vods.push(v);
      }
    }
    return { code: 1, msg: "数据列表", page: 1, pagecount: 1, limit: String(vods.length), total: vods.length, list: vods };
  }

  const d = wd
    ? await hgGet(`/api/search?q=${encodeURIComponent(wd)}&page=${pg}&size=${size}`)
    : await hgGet(`/api/videos?page=${pg}&size=${size}`);
  const data = d.data || {};
  const items = data.items || [];
  const pag = data.pagination || {};
  const list = items.map((it) =>
    ac === "list"
      ? toVod(it)
      : toVod(it, resolverUrl(base, it.id, it.total_episodes || it.episode_count || 0))
  );
  const out = {
    code: 1, msg: "数据列表",
    page: pag.page || pg, pagecount: pag.pages || 1,
    limit: String(size), total: pag.total ?? list.length, list,
  };
  if (ac === "list") out.class = CLASSES;
  return out;
}

export default {
  async fetch(request) {
    const u = new URL(request.url);
    const base = `${u.protocol}//${u.host}`;
    const path = u.pathname.replace(/\/+$/, "");
    try {
      if (path.endsWith("/api.php/provide/vod") || path === "") {
        const obj = await handleVod(u, base);
        return new Response(JSON.stringify(obj), {
          headers: { "Content-Type": "application/json; charset=utf-8" },
        });
      }
      if (path.startsWith("/play/")) {
        const seg = path.split("/");
        if (seg.length === 4 && /^\d+$/.test(seg[2]) && /^\d+$/.test(seg[3])) {
          const m3u8 = await hgPlayback(parseInt(seg[2]), parseInt(seg[3]));
          if (m3u8) return Response.redirect(m3u8, 302);
          return Response.json({ code: 0, msg: "播放地址获取失败" }, { status: 502 });
        }
      }
      if (path === "/health") return Response.json({ ok: true, upstream: UPSTREAM });
      return Response.json({ code: 0, msg: "not found" }, { status: 404 });
    } catch (e) {
      return Response.json({ code: 0, msg: "upstream error: " + String(e).slice(0, 120) }, { status: 502 });
    }
  },
};
