"""
monsnode 爬虫 v12 — 多层反 Cloudflare 传输 + HTTP 优先抓取
================================================================
为什么重写:
  v9 用 Playwright 真实导航抓列表页，2026-09-12 起 GitHub Actions 上
  page.goto(domcontentloaded) 对 *所有* 栏目 100% 超时 → pages_crawled=0，
  一条都存不进，用户看到「抓不全」。而 monsnode 的列表页其实是纯服务端渲染的
  静态 HTML，用普通 HTTP GET 就能拿到全部 80 张卡片。所以改为 httpx 直连。

v10 的改进:
  1. HTTP 直连列表页 (httpx)，稳定 / 极快 / 不受外部 CDN 与 JS 影响
  2. 修复分页参数: monsnode 只认 ?page=N (1..20)。旧的 ?p=N 被服务器忽略，
     导致普通栏目永远只抓到第 1 页。
  3. 新增 search.php 关键词抓取 —— 归档只暴露最新 ~1600 条 (20 页)，
     而搜索能直达整个历史库 (v 号低至几十万)，这是「抓全」的关键。
  4. MP4 解析改为 HTTP GET twjn.php?v=<id>，23 路并发 → 每轮可解析上万条
     (旧版 Playwright 每轮只解析 80 条)。
  5. 不再用「重试 3 次即永久放弃」——实测老视频的 twjn.php 依然有效，
     死链池是被旧版错误解析器毒化的，现在会持续流转全部待解析视频。
  6. 保底回退: 若 HTTP 被 Cloudflare 拦截，装过 playwright 时自动回退浏览器。
  7. v11 关键修复: Supabase/PostgREST 单次查询最多只返回 1000 行 —— 旧版
     sb_pending 不管 limit 设多大都只能拿到 1000 条, 解析队列被死死卡在
     1000/次。现改为 offset 分页拉取, 并新增 apply_mp4_results 批量写回 RPC
     (数据库还没建该函数时自动逐条 PATCH 兜底)。解析改为「边解析边写回」分块,
     避免一次性解析几万条后写回超时。
  8. v12 关键修复: monsnode 起对 GitHub Actions 的机房 IP 返回 Cloudflare 403 挑战页
     (住宅 IP / 浏览器正常, twjn.php 也一样被拦)。新增「传输层」抽象, 启动时自动探测,
     按 httpx(HTTP/2) → curl_cffi(伪装 Chrome TLS 指纹) → allorigins → codetabs 依次尝试,
     分别记住「列表抓取层」和「MP4 解析层」(可不同); 解析再兜底到 jina 阅读器。
     全部被拦时提前结束并明确报错, 不再把几万条当成「解析失败」空转。用 `python main.py test`
     会逐层打印结果, 一眼看出哪层可用。
  10. v14 发布页深挖: 新增「阶段3c」, 对本轮新抓视频的详情页 (/v<id>)
     抓取底部相关视频 (同作者/相关, 同一套 listn 结构, 复用 parse_cards),
     这是列表页/搜索之外的第三个发现维度, 全站覆盖补上最后一块。

9. v13 深挖轮换: 归档只暴露最新 ~1600 条, 关键词搜不到无标题老视频。每轮 full
     在阶段3之后加"阶段3b", 按 2 小时轮换跑 A.作者深挖 (库里作者名 → search.php,
     同一作者更多作品) / B.ID 扫段 (twjn.php 扫已知 id 邻居, tweet 链接自带作者)。
     扫到已入库行走 upsert 合并 (空字段不覆盖), 无损。另有 `deep` 单跑模式。

运行模式:
  python main.py full      # 抓列表 + 保存 + 解析一批 MP4 + 深挖轮换
  python main.py resolve   # 只解析数据库里待处理的 MP4 (轻量, 建议高频跑)
  python main.py deep      # 只跑深挖 (不碰正常栏目, 预算 3 倍, 手动补老数据)
  python main.py test      # 连通性自检, 打印每一步的 HTTP 状态, 用于排错
"""
import os
import sys
import re
import time
import json
import base64
import random
import threading
import html as htmlmod
import hashlib
from datetime import datetime, timezone, timedelta
from urllib.parse import urljoin, quote_plus, quote, unquote
from concurrent.futures import ThreadPoolExecutor, as_completed

import httpx
try:  # 支持 `python main.py` 和 `import scraper.main` 两种入口
    from .nested_links import extract_mp4_url, extract_nested_page_urls
except ImportError:
    from nested_links import extract_mp4_url, extract_nested_page_urls

try:
    from lang_util import classify_title, cn_score, is_chinese
except Exception:  # lang_util 缺失时降级为旧行为 (仅按 CJK 判中文, 不排序)
    def classify_title(text):
        return ("zh", 0.5) if re.search(r"[\u4e00-\u9fff]", text or "") else ("other", 0.0)
    def cn_score(text):
        return 0.5
    def is_chinese(text):
        return classify_title(text)[0] == "zh"

try:
    from curl_cffi import requests as creq  # 浏览器 TLS 指纹 (curl_cffi)
except Exception:
    creq = None

BASE_URL = "https://monsnode.com"

# ---------- 反 Cloudflare 传输层 ----------
# 2026-09-12 起 monsnode 对 GitHub Actions 的机房 IP 返回 Cloudflare 403 挑战页
# (住宅 IP / 浏览器正常访问, twjn.php 也一样被拦)。所以按顺序探测可用的「传输层」, 自动选择能通过的那层:
#   1) httpx 直连 (HTTP/2)
#   2) curl_cffi 伪装 Chrome 的 TLS 指纹 (绕过 CF 的 JA3 指纹拦截)
#   3) allorigins 公共代理中转
#   4) codetabs 公共代理中转
# 若以上全部被拦, 仅 MP4 解析再兜底到 jina 阅读器 (r.jina.ai, 只能解析, 不能抓列表)。
PROXY_ALLORIGINS = "https://api.allorigins.win/raw?url="
PROXY_CODETABS = "https://api.codetabs.com/v1/proxy?quest="
PROXY_CORSPROXY = "https://corsproxy.io/?url="
PROXY_JINA = "https://r.jina.ai/"
PROBE_MID = "26199120"  # 已知有效的 twjn id, 用于探测解析能力
JINA_MIN_INTERVAL = float(os.environ.get("JINA_MIN_INTERVAL", "3.0") or 3.0)  # jina 免费额度约 20 次/分


def _env_int(name, default):
    try:
        v = os.environ.get(name, "").strip()
        return int(v) if v else default
    except Exception:
        return default


# ---------- 可调参数 (都可用环境变量覆盖) ----------
ARCHIVE_MAX_PAGES   = _env_int("ARCHIVE_MAX_PAGES", 25)     # 归档 ?page=N 上限 (站点实际 ~20)
SEARCH_MAX_PAGES    = _env_int("SEARCH_MAX_PAGES", 15)      # 每个关键词最多翻多少页
RANK_MAX_PAGES      = _env_int("RANK_MAX_PAGES", 5)         # 每个排行周期最多翻多少页
CRAWL_TIME_BUDGET   = _env_int("CRAWL_TIME_BUDGET", 600)    # 抓列表总时间预算(秒)
MP4_WORKERS         = _env_int("MP4_WORKERS", 24)           # twjn.php 并发数
SB_WORKERS          = _env_int("SB_WORKERS", 16)            # 写 Supabase 并发数
FULL_RESOLVE_LIMIT  = _env_int("FULL_RESOLVE_LIMIT", 3000)  # full 模式解析条数
FULL_RESOLVE_BUDGET = _env_int("FULL_RESOLVE_BUDGET", 360)  # full 模式解析时间预算(秒)
RESOLVE_LIMIT       = _env_int("RESOLVE_LIMIT", 20000)      # resolve 模式解析条数
RESOLVE_BUDGET      = _env_int("RESOLVE_BUDGET", 900)       # resolve 模式解析时间预算(秒)

BATCH_SIZE = 100
REQUEST_TIMEOUT = 25

# ---------- 播放页 / 站点结构常量 ----------
CARD_SPLIT = '<div class="listn"'
RE_MID = re.compile(r"redirect\\.php\\?v=(\\d+)")
RE_IMG_SRC = re.compile(r'<img\\b[^>]*?\\bsrc="([^"]*)"', re.S)
RE_IMG_ALT = re.compile(r'<img\\b[^>]*?\\balt="([^"]*)"', re.S)
RE_A_TITLE = re.compile(r'<a\\b[^>]*?\\btitle="([^"]*)"', re.S)
RE_AUTHOR = re.compile(
    r'<div class="user">\\s*<a[^>]*>\\s*<div>\\s*<span>([^<]*)</span>', re.S
)
RE_ATOB = re.compile(r"atob\\(\\s*'([^']+)'\\s*\\)")
RE_MP4_URL = re.compile(r"https?://video\\.twimg\\.com/[^\\s'\"<>)\\]]+\\.mp4[^\\s'\"<>)\\]]*")
RE_BTN = re.compile(r'<a\\s+href="([^"]+)"[^>]*class="btn"[^>]*>(.*?)</a>', re.S)

UA_POOL = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
]

# 搜索词库: 用于翻出归档页看不到的历史内容 (归档只留最新 ~1600 条)
# 2026-10-20 站主要求: 降权 AV/日文词, 主攻中文标题 (内射/精神小妹/潜规则等)。
# 每轮 full 按小时轮换起点全量跑, 列表中中文占比 ≈ 长期入库中文占比。
DEFAULT_SEARCH_TERMS = [
    # 中文 (主力: 内射/剧情/网红/制服类, 推文原文多为中文)
    "内射", "中出", "颜射", "口爆", "深喉", "乳交", "后入", "潮吹",
    "高潮", "自慰", "口交", "足交", "精神小妹", "潜规则", "探花",
    "外围", "网红", "留学生", "反差", "绿帽", "换妻", "偷情", "出轨",
    "援交", "包养", "空姐", "护士", "学生妹", "学妹", "少妇", "熟女",
    "人妻", "按摩", "酒店", "同学", "邻居", "秘书", "模特", "主播",
    # 中文通用兜底 (高召回: 这类词出现在大量中文推文里, 标题叫"自拍"之类的也能捞到)
    "自拍", "原创", "情侣", "夫妻", "真实",
    # 英文/通用 (通用词, 中英文推文都命中)
    "amateur", "leak", "onlyfans", "tiktok", "asian", "lingerie",
    "bikini", "cosplay", "milf", "tease", "spy", "voyeur",
    # 日文 (少量保留, 降权)
    "素人", "盗撮", "巨乳", "中出し", "フェラ", "オナニー",
    "コスプレ", "JK",
    # 中文指定 (站主要求)
    "魏先生", "weilaoban888",
]


def _search_terms():
    raw = os.environ.get("SEARCH_TERMS", "").strip()
    if not raw:
        terms = DEFAULT_SEARCH_TERMS
    else:
        terms = [t.strip() for t in re.split(r"[,\\n]", raw) if t.strip()]
        if not terms:
            terms = DEFAULT_SEARCH_TERMS
    seen, out = set(), []
    for t in terms:
        if t not in seen:
            seen.add(t)
        out.append(t)
    return out


def _rotated_terms():
    """把搜索词轮换一个起点。单轮 full 抓取的时间预算有限, 若每次都从第 1 个词
    开始, 就永远只能抓到前几个词覆盖的历史区间。按小时轮换起点 → 多轮下来
    全部关键词都会被覆盖到。"""
    terms = _search_terms()
    if len(terms) <= 1:
        return terms
    bucket = int(time.time() // 3600)
    off = (bucket * 7) % len(terms)
    return terms[off:] + terms[:off]


# ---------------------------------------------------------------- 以下源文件后续内容同仓库现状，除下面解析逻辑外未更改。
