# 黄果短剧 · 苹果CMS 标准源适配层

黄果短剧（huangguoai.com）没有现成的 `api.php/provide/vod/` 源，它是自有接口。
本适配层把它包装成标准苹果CMS V10 源，任何支持 MacCMS 源的 App / 播放器 / 采集程序都能直接填。

## 黄果上游接口（已实测，2026-11-26）

| 用途 | 接口 |
|---|---|
| 列表 | `GET /api/videos?page=N&size=M`（全站约 1905 部，带 pagination） |
| 搜索 | `GET /api/search?q=关键词&page=N&size=M` |
| 详情 | `GET /api/videos/<id>`（含 episodes 分集列表） |
| 播放 | `POST /api/videos/<id>/episodes/<集>/playback`，body `{}`，返回 `data.streams.main` |

注意：播放 m3u8 和封面图都是**带时效签名**的地址（m3u8 为 AES-128 加密 HLS，
播放器原生支持；封面约 30 分钟过期）。所以适配层不在列表里存死链接：
详情（ac=detail）时现抓每一集的真实 m3u8；列表（ac=videolist）给的是
适配层自己的 `/play/<剧id>/<集>` 地址，点播那一刻才现抓签名 m3u8 并 302 跳转。

## 源地址长这样

```
https://<你的部署地址>/api.php/provide/vod/
```

支持标准参数：`ac=list|videolist|detail`、`pg`、`pagesize`、`wd`（搜索）、`ids`（详情）、`t=1`。
分类只有一个：`1 = 黄果短剧`；播放源标识 `hgm3u8`。

## 两种跑法（二选一，逻辑一致）

1. **Cloudflare Worker（推荐，有公开链接）**：Cloudflare 后台 → Workers →
   Create → 把 `worker.js` 全文粘贴进去 → Deploy。得到的
   `https://xxx.workers.dev/api.php/provide/vod/` 就是可直接填进 App 的源地址。
2. **Python 版（任意服务器/VPS）**：`python3 server.py 8787`（只用标准库），
   源地址为 `http://<服务器>/api.php/provide/vod/`；可用环境变量
   `PUBLIC_BASE` 固定对外基址、`HG_BASE` 换黄果线路域名（默认 huangguoai.com）。

## 本地自测

```
python3 server.py 8787
curl "http://127.0.0.1:8787/api.php/provide/vod/?ac=list&pagesize=3"
curl "http://127.0.0.1:8787/api.php/provide/vod/?ac=detail&ids=12"
curl -L "http://127.0.0.1:8787/play/12/2"   # 应得到 #EXTM3U 开头的 m3u8
```

2026-11-26 本地实测：列表 total=1905、搜索「神瞳」出 4 条、详情 id=12 共 21 集
全部拿到真实 m3u8、/play 跳转后 m3u8 返回 200。
