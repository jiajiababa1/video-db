import base64
import unittest

from scraper.nested_links import extract_mp4_url, extract_nested_page_urls
from scraper import main


class NestedLinkTests(unittest.TestCase):
    def test_extract_plain_mp4_with_query(self):
        url = "https://video.twimg.com/ext_tw_video/123/pu/vid/720x1280/clip.mp4?tag=12"
        self.assertEqual(extract_mp4_url(f'<a href="{url}">video</a>'), url)

    def test_extract_nested_atob_mp4(self):
        url = "https://video.twimg.com/amplify_video/123/vid/avc1/720x1280/clip.mp4?tag=14"
        inner = base64.b64encode(url.encode()).decode()
        outer = base64.b64encode(f"atob('{inner}')".encode()).decode()
        self.assertEqual(extract_mp4_url(f"<script>atob('{outer}')</script>"), url)

    def test_find_internal_iframe_and_redirect_only(self):
        html = '''<iframe src="/v123"></iframe><a href="redirect.php?v=45">next</a>
                  <iframe src="https://evil.example/v88"></iframe>'''
        self.assertEqual(
            extract_nested_page_urls(html, "https://monsnode.com/twjn.php?v=1"),
            ["https://monsnode.com/v123", "https://monsnode.com/redirect.php?v=45"],
        )

    def test_nested_page_counts_as_resolvable(self):
        self.assertTrue(main._resolve_payload_ok('<iframe src="/v123"></iframe>'))

    def test_resolve_one_prefers_public_redirect_video_anchor(self):
        media = "https://video.twimg.com/amplify_video/123/vid/avc1/720x1280/clip.mp4"
        seen = []

        class StubFetcher:
            def fetch_resolve(self, url, tries=2, referer=None):
                seen.append(url)
                return f'<a href="{media}">Video</a>'

        self.assertEqual(main.resolve_one(StubFetcher(), "45"), media)
        self.assertEqual(seen, ["https://monsnode.com/redirect.php?v=45"])

    def test_resolve_one_falls_back_to_existing_twjn_route(self):
        media = "https://video.twimg.com/ext_tw_video/123/pu/vid/clip.mp4"
        seen = []
        responses = {
            "https://monsnode.com/redirect.php?v=45": "<html>no direct anchor</html>",
            "https://monsnode.com/twjn.php?v=45": f'<a href="{media}">Video</a>',
        }

        class StubFetcher:
            def fetch_resolve(self, url, tries=2, referer=None):
                seen.append(url)
                return responses[url]

        self.assertEqual(main.resolve_one(StubFetcher(), "45"), media)
        self.assertEqual(seen, list(responses))

    def test_follow_nested_page_until_mp4(self):
        root = "https://monsnode.com/twjn.php?v=1"
        child = "https://monsnode.com/v123"
        media = "https://video.twimg.com/ext_tw_video/123/pu/vid/clip.mp4"
        fetcher = main.Fetcher.__new__(main.Fetcher)
        fetcher.blocked = False
        fetcher._stats = {"ok": 0, "fail": 0, "jina_ok": 0}
        responses = {root: '<iframe src="/v123"></iframe>', child: f'<video src="{media}"></video>'}
        seen = []
        fetcher._fetch_resolve_page = lambda url, tries=2, referer=None: seen.append(url) or responses.get(url)
        result = fetcher.fetch_resolve(root)
        self.assertEqual(seen, [root, child])
        self.assertEqual(main._extract_mp4(result), media)


if __name__ == "__main__":
    unittest.main()
