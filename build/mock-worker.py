"""Cross-origin stand-in for the standalone Cloudflare Worker
(cloudflare-worker/sync-worker.js). Runs on a DIFFERENT port from the static
site so the browser treats it as a different origin and actually exercises
CORS (preflight OPTIONS, Access-Control-Allow-Origin, etc.) the same way it
will against the real workers.dev deployment.

It mirrors both halves of the worker: the KV sync endpoint on the bare path,
and the book metadata proxy under /meta/*. The metadata half calls the real
Goodreads / Google Books / Open Library upstreams, so what you see locally is
what the deployed worker will return. Set GOOGLE_BOOKS_KEY in the environment
to exercise the Google Books provider; without it that provider is skipped,
exactly as in the worker."""

import http.server, socketserver, json, hashlib, sys, os, re, time
import urllib.request, urllib.parse, urllib.error
from concurrent.futures import ThreadPoolExecutor

PORT = 8744
STORE = {}
MIN_CODE = 16
ALLOWED_ORIGINS = {'http://localhost:8743', 'http://127.0.0.1:8743'}

CODE_RE = re.compile(r'^[A-Za-z0-9_-]+$')

META_TIMEOUT = 5
META_UA = 'Mozilla/5.0 (compatible; bookshelf/1.0; +https://github.com/Rai23nZ/bookshelf)'
# Mirrors IMG_HOSTS / MAX_IMG in cloudflare-worker/sync-worker.js.
IMG_HOSTS = {
    'i.gr-assets.com',
    'images.gr-assets.com',
    's.gr-assets.com',
    'covers.openlibrary.org',
    'books.google.com',
    'books.googleusercontent.com',
}
MAX_IMG = 8 * 1024 * 1024
GOOGLE_BOOKS_KEY = os.environ.get('GOOGLE_BOOKS_KEY', '')
META_CACHE = {}
# Each cover lookup occupies several workers at once and an unreachable
# provider holds one for the full timeout, so a small pool serialises the
# shelf-wide backfill badly. The real Worker has no such limit.
POOL = ThreadPoolExecutor(max_workers=16)


def read_code(handler):
    code = (handler.headers.get('x-sync-code') or '').strip()
    if len(code) < MIN_CODE or len(code) > 200:
        return None
    if not CODE_RE.match(code):
        return None
    return code


def kv_key(code):
    return 'shelf:' + hashlib.sha256(code.encode()).hexdigest()


# ---- book metadata (/meta/*) ------------------------------------------------
# Mirrors the provider set, normalised shape and merge rules of handleMeta() in
# cloudflare-worker/sync-worker.js. Keep the two in step.

def _get_json(url):
    req = urllib.request.Request(url, headers={
        'accept': 'application/json',
        # Goodreads sits behind CloudFront, which answers a UA-less request
        # with a 403 error page. Cloudflare's fetch() sends no UA by default,
        # so the worker sets the same one — that mismatch is exactly why this
        # worked locally and failed in production.
        'user-agent': META_UA,
    })
    with urllib.request.urlopen(req, timeout=META_TIMEOUT) as res:
        return json.loads(res.read().decode('utf-8', 'replace'))


def upgrade_goodreads_cover(url):
    # /nophoto/ is Goodreads' grey "no jacket" placeholder, not a cover — the
    # app has its own placeholder that matches the rest of the shelf.
    url = url or ''
    if '/nophoto/' in url:
        return ''
    return re.sub(r'\._S[XY]\d+_\.', '._SY475_.', url)


SERIES_SUFFIX_RE = re.compile(r'\(([^()]+?),\s*#\s*([^()]+?)\)\s*$')
SERIES_NO_RE = re.compile(r'^\d+(\.\d+)?$')


def parse_series_suffix(full_title):
    """Goodreads titles a book in a series "Memory Man (Amos Decker, #1)" and
    keeps the bare "Memory Man" elsewhere. The suffix is the only place a series
    name and number reach the app: no other provider returns either. A range
    ("#1-3") is a box set and a bracket with no "#" is a subtitle, so neither
    counts. Mirrors parseSeriesSuffix() in the worker."""
    m = SERIES_SUFFIX_RE.search(str(full_title or ''))
    if not m or not SERIES_NO_RE.match(m.group(2).strip()):
        return {'series': '', 'seriesNo': None}
    return {'series': m.group(1).strip(), 'seriesNo': float(m.group(2))}


def from_goodreads(q):
    url = 'https://www.goodreads.com/book/auto_complete?format=json&q=' + urllib.parse.quote(q)
    data = _get_json(url)
    if not isinstance(data, list):
        return []
    out = []
    for d in data:
        title = (d.get('bookTitleBare') or d.get('title') or '').strip()
        if not title:
            continue
        out.append({
            'title': title,
            'author': ((d.get('author') or {}).get('name') or '').strip(),
            'isbn': '', 'isbn13': '',
            'pages': d.get('numPages') or None,
            'avgRating': float(d['avgRating']) if d.get('avgRating') else None,
            # Ranks cover candidates: a summary edition has tens of ratings
            # where the book it summarises has tens of thousands.
            'ratingsCount': d.get('ratingsCount') or 0,
            'coverUrl': upgrade_goodreads_cover(d.get('imageUrl')),
            # Read off the full title, not the bare one preferred above.
            **parse_series_suffix(d.get('title')),
            'source': 'goodreads',
        })
    return out


def from_google_books(q):
    if not GOOGLE_BOOKS_KEY:
        return []
    url = ('https://www.googleapis.com/books/v1/volumes?maxResults=10&country=US&key='
           + urllib.parse.quote(GOOGLE_BOOKS_KEY) + '&q=' + urllib.parse.quote(q))
    data = _get_json(url)
    out = []
    for item in (data.get('items') or []):
        v = item.get('volumeInfo') or {}
        title = (v.get('title') or '').strip()
        if not title:
            continue
        ids = v.get('industryIdentifiers') or []
        pick = lambda t: next((x.get('identifier', '') for x in ids if x.get('type') == t), '')
        img = (v.get('imageLinks') or {}).get('thumbnail') or (v.get('imageLinks') or {}).get('smallThumbnail') or ''
        out.append({
            'title': title,
            'author': ((v.get('authors') or [''])[0] or '').strip(),
            'isbn': pick('ISBN_10'), 'isbn13': pick('ISBN_13'),
            'pages': v.get('pageCount') or None,
            'avgRating': v.get('averageRating') or None,
            'coverUrl': re.sub(r'^http:', 'https:', img),
            'source': 'google',
        })
    return out


def from_open_library(q):
    url = ('https://openlibrary.org/search.json?limit=10'
           '&fields=title,author_name,isbn,cover_i,number_of_pages_median,first_publish_year&q=' + urllib.parse.quote(q))
    data = _get_json(url)
    out = []
    for d in (data.get('docs') or []):
        title = (d.get('title') or '').strip()
        if not title:
            continue
        isbns = d.get('isbn') or []
        out.append({
            'title': title,
            'author': ((d.get('author_name') or [''])[0] or '').strip(),
            'isbn': isbns[0] if isbns else '',
            'isbn13': next((x for x in isbns if len(str(x)) == 13), ''),
            'pages': d.get('number_of_pages_median') or None,
            'avgRating': None,
            'coverUrl': ('https://covers.openlibrary.org/b/id/%s-M.jpg' % d['cover_i']) if d.get('cover_i') else '',
            # The WORK's first publication, not this edition's: a reissue must
            # not sort after its own sequel.
            'year': d.get('first_publish_year') or None,
            'source': 'openlibrary',
        })
    return out


NON_WORD_RE = re.compile(r'[^\w]+', re.UNICODE)


# Superscript digits survive the strip below (they are Unicode numbers), so
# "Alien³" would normalise to "alien³" — a string no provider ever returns.
# Folded to ASCII it becomes "alien3", one squeezed space from "Alien 3".
SUPERSCRIPT_DIGITS = str.maketrans('⁰¹²³⁴⁵⁶⁷⁸⁹', '0123456789')


def norm_text(s):
    # yo/ye folded: Goodreads and the shelf disagree about it constantly
    # ("Мария Семёнова" vs "Мария Семенова").
    folded = str(s or '').lower().replace('ё', 'е').translate(SUPERSCRIPT_DIGITS)
    return NON_WORD_RE.sub(' ', folded).strip()


LEAD_ARTICLE_RE = re.compile(r'^(the|a|an) ')


def core_title(t):
    # A leading article is dropped because the comparison is anchored at the
    # start: "Three Kingdoms" would otherwise fail against Goodreads' "The
    # Three Kingdoms. Luo Guanzhong".
    return LEAD_ARTICLE_RE.sub('', norm_text(re.sub(r'[(\[:].*$', '', str(t or ''))))


def search_title(title):
    """What is typed into a provider's search box, as opposed to what the
    answer is checked against. Goodreads' auto_complete returns nothing for a
    140-character title carrying its full subtitle, which is why "Empire of the
    Summer Moon: Quanah Parker and the Rise and Fall of the Comanches, ..." had
    no cover on the shelf while three words of it found the book in Add a book.
    Results are still matched against the full title, so the short stem cannot
    widen what is accepted. Mirrors searchTitle() in the worker."""
    # Goodreads' index has no superscripts and does not ignore them either:
    # "Alien³" returns Ruby Dixon and Bukowski, "Alien3" nothing at all, and
    # "Alien 3" the novelisation on the first line.
    t = re.sub(r'[⁰¹²³⁴⁵⁶⁷⁸⁹]+',
               lambda m: ' ' + m.group(0).translate(SUPERSCRIPT_DIGITS), str(title or ''))
    t = re.sub(r'\s+', ' ', t).strip()
    return re.sub(r'[(\[:].*$', '', t).strip() or t


def merge_key(r):
    words = norm_text(str(r['author']).split(',')[0]).split(' ')
    return core_title(r['title']) + '|' + (words[-1] if words else '')


def title_matches(want, got):
    """Goodreads' auto_complete is a search box, not a lookup: a weak query
    returns whatever was closest. "1С:Программирование..." truncates to "1С"
    and comes back with The Hunger Games. A wrong cover is worse than none."""
    # The second pair drops a trailing comma clause, so "The Hobbit" still
    # matches "The Hobbit, or There and Back Again". Not done in merge_key,
    # where it would over-merge titles sharing a first clause.
    pairs = [
        (core_title(want), core_title(got)),
        (core_title(str(want or '').split(',')[0]), core_title(str(got or '').split(',')[0])),
    ]
    for a, b in pairs:
        if not a or not b:
            continue
        # Spaces squeezed out for equality, so "Alien³" ("alien3") still equals
        # Goodreads' "Alien 3".
        if a == b or a.replace(' ', '') == b.replace(' ', ''):
            return True
        short, long = (a, b) if len(a) <= len(b) else (b, a)
        # The suffix has to begin a NEW word, and that word must not be a
        # number. One trailing character was enough for "Alien", "Aliens" and
        # "Alien³" — three separate Alan Dean Foster novelisations — to match
        # each other and share one jacket; without the number rule "Alien"
        # still matched "Alien 3", which is how Goodreads spells the third.
        if (long.startswith(short + ' ')
                and not long[len(short) + 1:][:1].isdigit()
                and len(short) >= max(4, len(long) * 0.5)):
            return True
    return False


def merge_results(lists):
    by_key = {}
    order = []
    for lst in lists:
        for r in lst:
            key = merge_key(r)
            seen = by_key.get(key)
            if seen is None:
                by_key[key] = dict(r)
                order.append(key)
                continue
            for field in ('isbn', 'isbn13', 'coverUrl', 'author', 'series'):
                if not seen.get(field) and r.get(field):
                    seen[field] = r[field]
            for field in ('pages', 'avgRating', 'ratingsCount', 'seriesNo', 'year'):
                if seen.get(field) is None and r.get(field) is not None:
                    seen[field] = r[field]
    return [by_key[k] for k in order]


def author_matches(want, got):
    """Surname-level and deliberately loose: editions credit authors
    inconsistently, but this still separates a summary's packager
    ("Short Reads", "BookRags") from the real author."""
    w = [x for x in norm_text(str(want or '').split(',')[0]).split(' ') if x]
    g = norm_text(got)
    if not w or not g:
        return False
    surname = w[-1]
    return len(surname) >= 3 and surname in g.split(' ')


def goodreads_cover(title, author, isbn):
    """Two stages, author required. Without the author in the query the real
    book is often absent from Goodreads' five hits entirely; with it, summary
    editions surface, and those are separated by their author field rather than
    by any title test. The title-only stage is the fallback for books whose
    title+author query returns nothing but study guides. Mirrors
    goodreadsCover() in the worker."""
    if isbn:
        try:
            return from_goodreads(isbn)
        except Exception:
            return []
    first_author = str(author or '').split(',')[0].strip()
    # Subtitle-stripped stages are appended, not substituted: the full title is
    # the more specific question and stays first, and the extra stages collapse
    # away for a title with no subtitle to drop.
    stem = search_title(title)
    queries = ([title + ' ' + first_author, stem + ' ' + first_author, stem]
               if first_author else [title, stem])
    queries = list(dict.fromkeys(queries))
    # Issued together, not one after the other: in series the two 5s provider
    # budgets would exceed the client's 9s cover-queue timeout, so the fallback
    # stage would die on exactly the books it exists to rescue. Preference is
    # still by query order, not by whichever answers first.
    futures = [POOL.submit(from_goodreads, q) for q in queries]
    for f in futures:
        try:
            hits = f.result(timeout=META_TIMEOUT + 2)
        except Exception:
            hits = []
        ok = rank_goodreads(hits, title, author)
        if ok:
            return ok
    return []


def rank_goodreads(hits, title, author):
    """The hits that are actually this book, best first."""
    first_author = str(author or '').split(',')[0].strip()
    ok = [r for r in hits if title_matches(title, r['title'])
          and (not first_author or author_matches(author, r['author']))]
    # An exact title beats a merely tolerated one, most-rated wins among
    # equals. The first half is what separates a family core_title() cannot:
    # "The Sandman: Act I", "Act II" and "Act III" all reduce to "sandman", so
    # on ratings alone the most popular volume answered for its siblings too.
    exact = norm_text(title)
    ok.sort(key=lambda r: (norm_text(r['title']) == exact, r.get('ratingsCount') or 0), reverse=True)
    return ok


def goodreads_info(title, author):
    """goodreads_cover()'s question asked one query at a time. A cover is wanted
    urgently, so those stages race; the series lookup runs for the whole shelf in
    the background, and three parallel queries per book is how a few hundred
    books get an IP blocked. Mirrors goodreadsInfo() in the worker."""
    first_author = str(author or '').split(',')[0].strip()
    stem = search_title(title)
    queries = list(dict.fromkeys([title + ' ' + first_author, stem + ' ' + first_author]
                                 if first_author else [title, stem]))
    last_error = None
    for q in queries:
        try:
            hits = from_goodreads(q)
        except Exception as e:
            last_error = e
            continue
        ok = rank_goodreads(hits, title, author)
        if ok:
            return ok
    # Every query failing is not "no such book": let the caller see it.
    if last_error:
        raise last_error
    return []


def cover_providers(title, author, isbn):
    """Open Library and Google Books do not have the summary problem and need
    the author to disambiguate, so they keep the combined query."""
    first_author = str(author or '').split(',')[0].strip()
    # Full title here, unlike the Goodreads stages: these two are ordinary
    # full-text searches that degrade with a long query rather than returning
    # nothing, and dropping a subtitle would make two books in one series
    # ("Alien: River of Pain", "Alien: Sea of Sorrows") one question.
    wide = isbn or (title + ((' ' + first_author) if first_author else '')).strip()
    # Google Books and Open Library go to the pool; Goodreads runs inline
    # because goodreads_cover() submits its own two queries to that same pool,
    # and a pooled task blocking on other pooled tasks deadlocks once the
    # workers are all occupied. Only the caller's thread may wait on the pool.
    jobs = [POOL.submit(from_google_books, wide), POOL.submit(from_open_library, wide)]
    lists = [goodreads_cover(title, author, isbn)]
    for f in jobs:
        try:
            lists.append(f.result(timeout=META_TIMEOUT + 2))
        except Exception as e:
            sys.stderr.write('[worker-mock] cover provider failed: %s\n' % e)
            lists.append([])
    return merge_results(lists)


def search_providers(q):
    """Returns (merged_results, per_provider_status). The status mirrors the
    worker's: a dead provider looks exactly like one with no matches, which is
    how a missing User-Agent on Goodreads went unnoticed in production."""
    jobs = [('goodreads', from_goodreads), ('google', from_google_books), ('openlibrary', from_open_library)]
    futures = [(name, POOL.submit(fn, q)) for name, fn in jobs]
    lists, providers = [], {}
    for name, f in futures:
        try:
            got = f.result(timeout=META_TIMEOUT + 2)
            providers[name] = ('%d results' % len(got)) if got else 'no results'
            lists.append(got)
        except Exception as e:
            providers[name] = 'failed: %s' % e
            sys.stderr.write('[worker-mock] provider %s failed: %s\n' % (name, e))
            lists.append([])
    if not GOOGLE_BOOKS_KEY:
        providers['google'] = 'skipped (no GOOGLE_BOOKS_KEY secret)'
    return merge_results(lists), providers


def cached(key, ttl, produce, worth_keeping=None):
    hit = META_CACHE.get(key)
    if hit and hit[0] > time.time():
        return hit[1]
    value = produce()
    # A producer that cannot tell "nothing exists" from "every provider timed
    # out" lets the caller refuse to pin the second for a week.
    if worth_keeping is None or worth_keeping(value):
        META_CACHE[key] = (time.time() + ttl, value)
    return value


def book_info(title, author):
    """A book's series and first-publication year, for the Lists screen. Same
    providers and the same title/author checks as the cover lookup: the answer
    is attached to the user's book silently, so a wrong one is worse than none.
    Series comes from Goodreads, year from Open Library. By title and author
    only, never isbn: Goodreads answers an isbn with the edition's own listing,
    which has no "(Series, #N)" suffix, so books in a series would come back as
    standalones. Mirrors bookInfo()."""
    first_author = str(author or '').split(',')[0].strip()
    # Google Books is left out: it knows neither series nor first-publication
    # year. Open Library goes to the pool; Goodreads runs inline for the reason
    # cover_providers() gives.
    job = POOL.submit(from_open_library, (title + ((' ' + first_author) if first_author else '')).strip())
    lists = []
    # A provider that FAILED is not one that found nothing. With Goodreads down a
    # numbered series simply cannot appear, so the answer is incomplete and must
    # not be remembered as the truth.
    partial = False
    try:
        lists.append(goodreads_info(title, author))
    except Exception as e:
        sys.stderr.write('[worker-mock] info goodreads failed: %s\n' % e)
        lists.append([])
        partial = True
    try:
        lists.append(job.result(timeout=META_TIMEOUT + 2))
    except Exception as e:
        sys.stderr.write('[worker-mock] info openlibrary failed: %s\n' % e)
        lists.append([])
        partial = True
    results = merge_results(lists)
    ok = [r for r in results if title_matches(title, r['title'])
          and (not author or author_matches(author, r['author']))]
    # Series only counts WITH a number: an unnumbered one cannot be ordered.
    with_series = next((r for r in ok if r.get('series') and r.get('seriesNo') is not None), None)
    with_year = next((r for r in ok if r.get('year')), None)
    return {
        # `empty`: nothing came back at all. With `partial` as well that is an
        # outage or a block; without it, a book no provider has heard of.
        'empty': len(results) == 0,
        'partial': partial,
        'series': with_series['series'] if with_series else '',
        'seriesNo': with_series['seriesNo'] if with_series else None,
        'year': with_year['year'] if with_year else None,
    }


class Handler(http.server.BaseHTTPRequestHandler):
    def _cors(self, origin):
        if origin in ALLOWED_ORIGINS:
            self.send_header('access-control-allow-origin', origin)
        self.send_header('access-control-allow-methods', 'GET, PUT, OPTIONS')
        self.send_header('access-control-allow-headers', 'content-type, x-sync-code, x-base-updated-at, x-force-overwrite')
        self.send_header('access-control-expose-headers', 'x-cloud-updated-at')
        self.send_header('vary', 'origin')

    def _json(self, obj, status=200):
        origin = self.headers.get('origin') or ''
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        self._cors(origin)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        origin = self.headers.get('origin') or ''
        self.send_response(204)
        self._cors(origin)
        self.end_headers()

    def do_GET(self):
        # Sync ignores the path and always has, so routing is additive: peel
        # off /meta/* and let everything else fall through unchanged.
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith('/meta/'):
            return self._meta(parsed)

        code = read_code(self)
        if not code:
            return self._json({'error': 'missing or malformed sync code'}, 400)
        stored = STORE.get(kv_key(code))
        if not stored:
            return self._json({'error': 'no shelf stored under this code'}, 404)
        origin = self.headers.get('origin') or ''
        body = stored.encode()
        self.send_response(200)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(body)))
        try:
            parsed_stored = json.loads(stored)
            if parsed_stored.get('updatedAt') is not None:
                self.send_header('x-cloud-updated-at', str(parsed_stored['updatedAt']))
        except Exception:
            pass
        self._cors(origin)
        self.end_headers()
        self.wfile.write(body)

    def _meta(self, parsed):
        params = urllib.parse.parse_qs(parsed.query)
        get = lambda k: (params.get(k) or [''])[0].strip()

        # Unauthenticated on purpose: an <img> cannot send x-sync-code. Kept
        # narrow by the host allowlist instead. Mirrors handleImage() in the
        # worker — keep the two in step.
        if parsed.path == '/meta/img':
            return self._meta_img(get('u'))

        # Format check only, never a KV lookup — a device that has a code but
        # has never uploaded must still be able to search.
        if not read_code(self):
            return self._json({'error': 'missing or malformed sync code'}, 400)

        if parsed.path == '/meta/search':
            q = get('q')
            if not q:
                return self._json({'results': []})
            try:
                limit = max(1, min(20, int(get('limit') or 8)))
            except ValueError:
                limit = 8
            results, providers = cached('search:' + norm_text(q), 7 * 24 * 3600, lambda: search_providers(q))
            sys.stderr.write('[worker-mock] /meta/search %r -> %d results %s\n' % (q, len(results), providers))
            return self._json({'results': results[:limit], 'providers': providers})

        if parsed.path == '/meta/cover':
            isbn, title, author = get('isbn'), get('title'), get('author')
            # Keyed on the FULL title, not the stem the providers are queried
            # with: "The Sandman: Act I/II/III" are three questions with three
            # answers, and a stripped key handed all of them the first one.
            q = isbn or (title + ((' ' + author.split(',')[0]) if author else '')).strip()
            if not q:
                return self._json({'error': 'nothing to look up'}, 400)

            def resolve():
                results = cover_providers(title, author, isbn)
                # An isbn already identifies the edition; a title search does
                # not, and has to be checked against what came back.
                ok = results if isbn else [r for r in results if title_matches(title, r['title'])]
                # Goodreads entries arrive already author-filtered and ranked by
                # goodreads_cover(), and merge_results keeps them first. This
                # only promotes an author match within the Open Library /
                # Google Books tail, by stable partition so ranking survives.
                if author:
                    ok = ([r for r in ok if author_matches(author, r['author'])]
                          + [r for r in ok if not author_matches(author, r['author'])])
                hit = next((r for r in ok if r.get('coverUrl')), None)
                return {'coverUrl': hit['coverUrl'], 'source': hit['source']} if hit else {}

            found = cached('cover:' + norm_text(q), 30 * 24 * 3600, resolve)
            if not found.get('coverUrl'):
                return self._json({'error': 'no cover found'}, 404)
            sys.stderr.write('[worker-mock] /meta/cover %r -> %s\n' % (q, found['source']))
            return self._json(found)

        if parsed.path == '/meta/info':
            title, author = get('title'), get('author')
            if not title:
                return self._json({'error': 'nothing to look up'}, 400)
            q = title + ((' ' + author.split(',')[0]) if author else '')
            info = cached('info:' + norm_text(q), 7 * 24 * 3600,
                          lambda: book_info(title, author), lambda v: not v['partial'])
            sys.stderr.write('[worker-mock] /meta/info %r -> %s\n' % (q, info))
            return self._json(info)

        return self._json({'error': 'not found'}, 404)

    def _meta_img(self, src):
        try:
            target = urllib.parse.urlparse(src)
        except Exception:
            return self._json({'error': 'bad or missing u parameter'}, 400)
        if target.scheme != 'https' or target.hostname not in IMG_HOSTS:
            return self._json({'error': 'host not allowed'}, 403)
        try:
            req = urllib.request.Request(src, headers={'user-agent': META_UA})
            with urllib.request.urlopen(req, timeout=15) as res:
                ctype = res.headers.get('content-type') or ''
                if not ctype.startswith('image/'):
                    return self._json({'error': 'not an image'}, 415)
                body = res.read(MAX_IMG + 1)
        except urllib.error.HTTPError as e:
            return self._json({'error': 'upstream %d' % e.code}, 404 if e.code == 404 else 502)
        except Exception:
            return self._json({'error': 'upstream unreachable'}, 502)
        if len(body) > MAX_IMG:
            return self._json({'error': 'image too large'}, 413)

        origin = self.headers.get('origin') or ''
        self.send_response(200)
        self.send_header('content-type', ctype)
        self.send_header('content-length', str(len(body)))
        self.send_header('cache-control', 'public, max-age=31536000, immutable')
        self._cors(origin)
        self.end_headers()
        self.wfile.write(body)

    def do_PUT(self):
        code = read_code(self)
        if not code:
            return self._json({'error': 'missing or malformed sync code'}, 400)
        n = int(self.headers.get('content-length') or 0)
        raw = self.rfile.read(n).decode('utf-8', 'replace')
        try:
            data = json.loads(raw)
        except Exception:
            return self._json({'error': 'body is not JSON'}, 400)
        if not isinstance(data.get('slim'), list):
            return self._json({'error': 'not a shelf snapshot'}, 400)

        key = kv_key(code)
        force = self.headers.get('x-force-overwrite') == '1'
        base_header = self.headers.get('x-base-updated-at')
        has_base = base_header is not None and base_header.strip() != ''
        existing_updated_at = None
        existing_books = 0

        existing_raw = STORE.get(key)
        if existing_raw:
            try:
                existing = json.loads(existing_raw)
                if isinstance(existing.get('updatedAt'), (int, float)):
                    existing_updated_at = existing['updatedAt']
                if isinstance(existing.get('slim'), list):
                    existing_books = len(existing['slim'])
            except Exception:
                pass

        if not force and has_base and existing_updated_at is not None:
            try:
                base = float(base_header)
                mismatch = base != existing_updated_at
            except ValueError:
                mismatch = True
            if mismatch:
                return self._json({
                    'error': 'conflict',
                    'serverUpdatedAt': existing_updated_at,
                    'serverBooks': existing_books,
                }, 409)

        now = int(time.time() * 1000)
        data['updatedAt'] = max(now, int(existing_updated_at) + 1) if existing_updated_at is not None else now
        STORE[key] = json.dumps(data)
        sys.stderr.write('[worker-mock] stored %d books (rev %s), origin=%s\n' % (len(data['slim']), data['updatedAt'], self.headers.get('origin')))
        return self._json({'ok': True, 'books': len(data['slim']), 'updatedAt': data['updatedAt']})

    def log_message(self, fmt, *args):
        sys.stderr.write('[worker-mock] ' + (fmt % args) + '\n')


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


if __name__ == '__main__':
    with Server(('127.0.0.1', PORT), Handler) as httpd:
        sys.stderr.write('[worker-mock] serving cross-origin sync mock on %d\n' % PORT)
        httpd.serve_forever()
