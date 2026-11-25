#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
黄果短剧 (huangguoai.com) -> 苹果CMS V10 标准源适配层

黄果没有现成的 api.php/provide/vod 源, 它是自有接口:
  列表  GET  /api/videos?page=N&size=M
  搜索  GET  /api/search?q=关键词&page=N&size=M
  详情  GET  /api/videos/<id>            (含 episodes 分集)
  播放  POST /api/videos/<id>/episodes/<集>/playback  body {}
        -> data.streams.main 是带时效签名的 m3u8 (AES-128 HLS)
  封面也是带签名、约 30 分钟过期的地址。

所以本适配层把黄果包装成标准 MacCMS 源:
  GET /api.php/provide/vod/?ac=list|videolist|detail&pg=&pagesize=&wd=&ids=&t=
  - ac=detail 时现抓每一集的真实 m3u8 拼 vod_play_url;
  - ac=videolist 时 vod_play_url 给的是本适配层的 /play/<id>/<集> 跳转地址,
    点播时才现抓签名 m3u8 并 302 过去, 永远新鲜;
  - GET /play/<id>/<集> -> 302 到新鲜 m3u8。

只用 Python 标准库。运行:  python3 server.py [端口, 默认 8787]
公开基址 (拼 /play 地址用) 可用环境变量 PUBLIC_BASE 固定, 不设则按请求 Host 推导。
"""
import json
import os
import sys
import urllib.request
import urllib.error
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = os.environ.get("HG_BASE", "https://huangguoai.com").rstrip("/")
UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15"
PLAY_FROM = "hgm3u8"
CLASSES = [{"type_id": 1, "type_pid": 0, "type_name": "黄果短剧"}]


def hg_get(path):
    req = urllib.request.Request(UPSTREAM + path, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode("utf-8", "replace"))


def hg_playback(vid, ep):
    """POST 播放接口 -> 该集新鲜的 m3u8 (取不到返回空串)"""
    url = f"{UPSTREAM}/api/videos/{vid}/episodes/{ep}/playback"
    req = urllib.request.Request(
        url,
        data=b"{}",
        method="POST",
        headers={
            "User-Agent": UA,
            "Content-Type": "application/json",
            "Referer": f"{UPSTREAM}/video/{vid}/",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            d = json.loads(r.read().decode("utf-8", "replace"))
        streams = (d.get("data") or {}).get("streams") or {}
        return streams.get("main") or streams.get("hevc") or ""
    except Exception:
        return ""


def fmt_duration(sec):
    try:
        s = int(float(sec))
    except Exception:
        return ""
    return f"{s // 60}:{s % 60:02d}"


def item_to_vod(it, play_url=""):
    total = it.get("total_episodes") or it.get("episode_count") or 0
    finished = it.get("is_finished")
    remarks = f"全{total}集" if finished and total else (f"更新至第{total}集" if total else "")
    tags = it.get("tags") or []
    author = (it.get("author") or {}).get("name") or ""
    vod = {
        "vod_id": it.get("id"),
        "vod_name": it.get("title") or "",
        "type_id": 1,
        "type_name": "黄果短剧",
        "vod_pic": it.get("cover") or "",
        "vod_actor": author,
        "vod_director": "",
        "vod_remarks": remarks,
        "vod_year": (it.get("created_at") or "")[:4],
        "vod_area": "中国",
        "vod_lang": "国语",
        "vod_class": ",".join(tags),
        "vod_score": str(it.get("score") or ""),
        "vod_duration": fmt_duration(it.get("duration")),
        "vod_time": it.get("created_at") or "",
        "vod_content": (it.get("description") or "").strip(),
        "vod_play_from": PLAY_FROM,
        "vod_play_server": "",
        "vod_play_note": "",
    }
    if play_url:
        vod["vod_play_url"] = play_url
    return vod


def resolver_play_url(base, vid, ep_count):
    parts = []
    for ep in range(1, (ep_count or 0) + 1):
        parts.append(f"第{ep}集${base}/play/{vid}/{ep}")
    return "#".join(parts)


def detail_vod(vid, base, direct=True):
    d = hg_get(f"/api/videos/{vid}")
    data = d.get("data") or {}
    if not data:
        return None
    eps = data.get("episodes") or []
    ep_nums = [e.get("ep_num") or (i + 1) for i, e in enumerate(eps)] or list(
        range(1, (data.get("total_episodes") or data.get("episode_count") or 0) + 1)
    )
    if direct:
        with ThreadPoolExecutor(max_workers=8) as ex:
            urls = list(ex.map(lambda ep: hg_playback(vid, ep), ep_nums))
        parts = [f"第{ep}集${u}" for ep, u in zip(ep_nums, urls) if u]
        play_url = "#".join(parts)
    else:
        play_url = resolver_play_url(base, vid, len(ep_nums))
    merged = dict(data)
    merged.setdefault("title", data.get("title"))
    return item_to_vod(merged, play_url)


def handle_vod(params, base):
    ac = (params.get("ac") or ["list"])[0]
    pg = max(1, int((params.get("pg") or ["1"])[0] or 1))
    size = min(100, max(1, int((params.get("pagesize") or ["20"])[0] or 20)))
    wd = (params.get("wd") or [""])[0].strip()
    ids = (params.get("ids") or [""])[0].strip()

    if ac == "detail" and ids:
        vods = []
        for vid in [x for x in ids.split(",") if x.strip().isdigit()]:
            v = detail_vod(int(vid), base, direct=True)
            if v:
                vods.append(v)
        return {"code": 1, "msg": "数据列表", "page": 1, "pagecount": 1,
                "limit": str(len(vods)), "total": len(vods), "list": vods}

    if wd:
        q = urllib.parse.quote(wd)
        d = hg_get(f"/api/search?q={q}&page={pg}&size={size}")
    else:
        d = hg_get(f"/api/videos?page={pg}&size={size}")
    data = d.get("data") or {}
    items = data.get("items") or []
    pag = data.get("pagination") or {}
    vods = []
    for it in items:
        if ac == "videolist":
            pu = resolver_play_url(base, it.get("id"),
                                   it.get("total_episodes") or it.get("episode_count") or 0)
            vods.append(item_to_vod(it, pu))
        elif ac == "detail":
            vods.append(item_to_vod(it, resolver_play_url(
                base, it.get("id"), it.get("total_episodes") or it.get("episode_count") or 0)))
        else:
            vods.append(item_to_vod(it))
    out = {"code": 1, "msg": "数据列表", "page": pag.get("page", pg),
           "pagecount": pag.get("pages", 1), "limit": str(size),
           "total": pag.get("total", len(vods)), "list": vods}
    if ac in ("list", ""):
        out["class"] = CLASSES
    return out


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _base(self):
        pub = os.environ.get("PUBLIC_BASE", "").rstrip("/")
        if pub:
            return pub
        host = self.headers.get("Host") or "localhost"
        scheme = self.headers.get("X-Forwarded-Proto") or "http"
        return f"{scheme}://{host}"

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path.rstrip("/")
        params = urllib.parse.parse_qs(parsed.query)
        try:
            if path.endswith("/api.php/provide/vod") or path == "":
                self._json(handle_vod(params, self._base()))
                return
            if path.startswith("/play/"):
                seg = path.split("/")
                if len(seg) == 4 and seg[2].isdigit() and seg[3].isdigit():
                    m3u8 = hg_playback(int(seg[2]), int(seg[3]))
                    if m3u8:
                        self.send_response(302)
                        self.send_header("Location", m3u8)
                        self.end_headers()
                        return
                    self._json({"code": 0, "msg": "播放地址获取失败"}, 502)
                    return
            if path == "/health":
                self._json({"ok": True, "upstream": UPSTREAM})
                return
            self._json({"code": 0, "msg": "not found"}, 404)
        except Exception as e:
            self._json({"code": 0, "msg": f"upstream error: {str(e)[:120]}"}, 502)


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("PORT", "8787"))
    ThreadingHTTPServer(("0.0.0.0", port), Handler).serve_forever()
