import base64
import gzip
import hashlib
import json
import os
import subprocess
import sys
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD_PY = os.path.join(ROOT, 'build', 'build.py')
OUT_HTML = os.path.join(ROOT, 'pwa', 'index.html')
APP_UUID = 'a7dfff90-c9a5-4dbd-9bc5-23f18950d196'


class BuildTests(unittest.TestCase):
    def test_build_is_deterministic_and_clean(self):
        r1 = subprocess.run([sys.executable, BUILD_PY], cwd=ROOT, capture_output=True, text=True, check=True)
        with open(OUT_HTML, 'rb') as f:
            h1 = hashlib.sha256(f.read()).hexdigest()
        r2 = subprocess.run([sys.executable, BUILD_PY], cwd=ROOT, capture_output=True, text=True, check=True)
        with open(OUT_HTML, 'rb') as f:
            h2 = hashlib.sha256(f.read()).hexdigest()
        self.assertEqual(h1, h2, 'Rebuilding unchanged sources must produce identical bytes')
        self.assertIn('round-trip verified', r1.stdout)
        self.assertIn('round-trip verified', r2.stdout)

        with open(OUT_HTML, 'r', encoding='utf-8') as f:
            text = f.read()
        self.assertNotIn('fonts.googleapis.com', text)
        self.assertNotIn('/* __SUPPORT_LAYER__ */', text)
        self.assertNotIn('/* __DEFAULT_SYNC_URL__ */', text)

        lines = text.splitlines()
        for tag in ('manifest', 'ext_resources', 'page_order', 'template'):
            idx = next(i + 1 for i, l in enumerate(lines) if l.strip().startswith(f'<script type="__bundler/{tag}">'))
            self.assertNotIn('</script>', lines[idx].lower(), f'Unescaped </script> inside __bundler/{tag}')
            json.loads(lines[idx])

        midx = next(i + 1 for i, l in enumerate(lines) if l.strip().startswith('<script type="__bundler/manifest">'))
        manifest = json.loads(lines[midx])
        app_html = gzip.decompress(base64.b64decode(manifest[APP_UUID]['data'])).decode('utf-8')
        self.assertNotIn('__BUILD_ID__', app_html)
        self.assertNotIn('/* __APP_CSS__ */', app_html)
        self.assertNotIn('/* __APP_JS__ */', app_html)
        self.assertIn('role="status"', app_html)
        self.assertIn('id="confirm-delete-dialog"', app_html)
        self.assertIn('id="sync-conflict-dialog"', app_html)
        self.assertNotIn('window.confirm', app_html)


if __name__ == '__main__':
    unittest.main()
