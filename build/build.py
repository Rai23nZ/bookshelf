"""Build pwa/index.html deterministically from build/shell.html and modular src/.

    build/shell.html       bundle shell: runtime, Bitter + Golos Text Cyrillic
                           OFL fonts, React, book catalog.
    src/templates/app.html x-dc HTML template
    src/styles/app.css     theme tokens, WCAG AA contrast, responsive layout
    src/js/*.js            ordered modules (config -> domain -> csv -> covers
                           -> sync -> app)
    src/support.js         offline layer: background worker, IDB cover cache,
                           conflict-aware sync outbox

Run after editing anything in src/:

    python build/build.py

Output is byte-deterministic (gzip mtime=0) and verified round-trip.
"""
import base64
import gzip
import hashlib
import io
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHELL = os.path.join(ROOT, 'build', 'shell.html')
TEMPLATE = os.path.join(ROOT, 'src', 'templates', 'app.html')
CSS = os.path.join(ROOT, 'src', 'styles', 'app.css')
JS_ORDER = [
    os.path.join(ROOT, 'src', 'js', 'config.js'),
    os.path.join(ROOT, 'src', 'js', 'domain.js'),
    os.path.join(ROOT, 'src', 'js', 'csv.js'),
    os.path.join(ROOT, 'src', 'js', 'sync.js'),
    os.path.join(ROOT, 'src', 'js', 'covers.js'),
    os.path.join(ROOT, 'src', 'js', 'app.js'),
]
SUPPORT = os.path.join(ROOT, 'src', 'support.js')
OUT = os.path.join(ROOT, 'pwa', 'index.html')

APP_UUID = 'a7dfff90-c9a5-4dbd-9bc5-23f18950d196'
SUPPORT_MARKER = '/* __SUPPORT_LAYER__ */'
BUILD_MARKER = '__BUILD_ID__'
CSS_MARKER = '/* __APP_CSS__ */'
JS_MARKER = '/* __APP_JS__ */'
SYNC_URL_MARKER = '/* __DEFAULT_SYNC_URL__ */'


def read(path):
    with open(path, 'r', encoding='utf-8') as f:
        return f.read()


def extract_default_sync_url(config_src):
    m = re.search(r"const\s+SYNC_URL_FALLBACK\s*=\s*'([^']+)';", config_src)
    if not m:
        sys.exit('build: SYNC_URL_FALLBACK not found in src/js/config.js')
    return m.group(1)


def assemble_app():
    template = read(TEMPLATE)
    css = read(CSS)
    js_parts = [read(p) for p in JS_ORDER]
    default_sync_url = extract_default_sync_url(js_parts[0])
    app_js = '\n\n'.join(part.rstrip() for part in js_parts) + '\n'

    if template.count(CSS_MARKER) != 1:
        sys.exit('build: expected exactly one %s in template' % CSS_MARKER)
    if template.count(JS_MARKER) != 1:
        sys.exit('build: expected exactly one %s in template' % JS_MARKER)

    assembled = template.replace(CSS_MARKER, css.rstrip()).replace(JS_MARKER, app_js.rstrip())
    return assembled, default_sync_url


def main():
    with open(SHELL, 'r', encoding='utf-8', newline='') as f:
        lines = f.readlines()

    app, default_sync_url = assemble_app()
    support_raw = read(SUPPORT)
    if support_raw.count(SYNC_URL_MARKER) != 1:
        sys.exit('build: expected exactly one %s in src/support.js' % SYNC_URL_MARKER)
    support = support_raw.replace(SYNC_URL_MARKER, default_sync_url)

    # Content hash of all assembled sources (before build_id substitution).
    count = app.count(BUILD_MARKER)
    if count != 1:
        sys.exit('build: expected exactly one %s in assembled app, found %d' % (BUILD_MARKER, count))
    build_id = hashlib.sha256((app + support).encode('utf-8')).hexdigest()[:8]
    app = app.replace(BUILD_MARKER, build_id)

    # Swap app payload inside __bundler/manifest.
    midx = None
    for i, line in enumerate(lines):
        if line.strip().startswith('<script type="__bundler/manifest">'):
            midx = i + 1
            break
    if midx is None:
        sys.exit('build: manifest script tag not found in shell.html')

    manifest = json.loads(lines[midx])
    entry = manifest.get(APP_UUID)
    if entry is None:
        sys.exit('build: app uuid %s missing from manifest' % APP_UUID)
    if entry['mime'] != 'text/html' or not entry['compressed']:
        sys.exit('build: unexpected app entry shape')

    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode='wb', mtime=0) as gz:
        gz.write(app.encode('utf-8'))
    entry['data'] = base64.b64encode(buf.getvalue()).decode('ascii')
    lines[midx] = json.dumps(manifest, separators=(',', ':'), ensure_ascii=False) + '\n'

    # Inject support layer.
    hits = [i for i, line in enumerate(lines) if SUPPORT_MARKER in line]
    if len(hits) != 1:
        sys.exit('build: expected exactly one %s marker, found %d' % (SUPPORT_MARKER, len(hits)))
    lines[hits[0]] = support if support.endswith('\n') else support + '\n'

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8', newline='') as f:
        f.writelines(lines)

    # Verify round-trip and absence of stale markers / external font links.
    written = read(OUT)
    out_lines = written.splitlines(keepends=True)
    packed = json.loads(out_lines[midx])[APP_UUID]['data']
    roundtrip = gzip.decompress(base64.b64decode(packed)).decode('utf-8')
    if roundtrip != app:
        sys.exit('build: app payload failed round-trip verification')
    for marker in (SUPPORT_MARKER, BUILD_MARKER, CSS_MARKER, JS_MARKER, SYNC_URL_MARKER):
        if marker in written or marker in roundtrip:
            sys.exit('build: unresolved marker %s in output' % marker)
    if 'fonts.googleapis.com' in written or 'fonts.googleapis.com' in roundtrip:
        sys.exit('build: unexpected external fonts.googleapis.com reference in output')
    if support.strip() not in written:
        sys.exit('build: support layer missing from output')

    print('build   %s' % build_id)
    print('app     %6d chars  sha %s' % (len(app), hashlib.sha256(app.encode()).hexdigest()[:12]))
    print('support %6d chars  sha %s' % (len(support), hashlib.sha256(support.encode()).hexdigest()[:12]))
    print('output  %6d bytes -> %s' % (os.path.getsize(OUT), os.path.relpath(OUT, ROOT)))
    print('round-trip verified')


if __name__ == '__main__':
    main()
