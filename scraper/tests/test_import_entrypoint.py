"""Verify both entrypoint import styles used by CLI and CI."""
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


class ScraperImportTests(unittest.TestCase):
    def test_package_import_resolves_nested_helpers(self):
        from scraper import main

        self.assertTrue(callable(main.main))
        self.assertTrue(callable(main.extract_nested_page_urls))

    def test_direct_script_module_import_resolves_nested_helpers(self):
        env = os.environ.copy()
        env["PYTHONPATH"] = str(ROOT / "scraper")
        subprocess.run(
            [sys.executable, "-c", "import main; assert callable(main.extract_nested_page_urls)"],
            cwd=ROOT,
            env=env,
            check=True,
        )


if __name__ == "__main__":
    unittest.main()
