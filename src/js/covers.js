// Cover image cache (localStorage + IndexedDB blobs via window.bookshelfDB)
// and book metadata lookup queue (series & first-publication year).

class CoversService {
  constructor(sync, hooks) {
    this.sync = sync;
    this.onChange = hooks.onChange;
    this.onNotify = hooks.onNotify;
    this.getBooks = hooks.getBooks;
    this.isReady = hooks.isReady;

    this.covers = {};
    this.stage = {};
    this.meta = {};
    this.metaVersion = 0;
    this.offlineCovers = {};
    this.cachingCovers = new Set();
    this.requested = new Set();
    this.queue = [];
    this.inflight = 0;
    this.infoRequested = new Set();
    this.info = { running: false, done: 0, total: 0 };
    this.backfill = { running: false, cancel: false, done: 0, failed: 0, total: 0 };
  }

  loadAll() {
    this.loadCovers();
    this.loadMeta();
    this.migrateCovers().catch(() => {}).then(() => this.loadOfflineCovers());
  }

  loadMeta() {
    try {
      const raw = localStorage.getItem(META_KEY);
      const cached = raw && JSON.parse(raw);
      if (cached && typeof cached === 'object') {
        Object.assign(this.meta, cached);
        this.metaVersion++;
      }
    } catch (e) { /* corrupt cache */ }
  }

  saveMeta() {
    clearTimeout(this._saveMeta);
    this._saveMeta = setTimeout(() => {
      try { localStorage.setItem(META_KEY, JSON.stringify(this.meta)); } catch (e) { /* blocked */ }
    }, 500);
  }

  loadCovers() {
    try {
      const raw = localStorage.getItem(COVER_KEY);
      const cached = raw && JSON.parse(raw);
      if (cached && typeof cached === 'object') Object.assign(this.covers, cached);
    } catch (e) { /* corrupt cache */ }
    try {
      const raw = localStorage.getItem(STAGE_KEY);
      const cached = raw && JSON.parse(raw);
      if (cached && typeof cached === 'object') Object.assign(this.stage, cached);
    } catch (e) { /* corrupt cache */ }
  }

  saveCovers() {
    clearTimeout(this._saveCovers);
    this._saveCovers = setTimeout(() => {
      try { localStorage.setItem(COVER_KEY, JSON.stringify(this.covers)); } catch (e) { /* blocked */ }
      try { localStorage.setItem(STAGE_KEY, JSON.stringify(this.stage)); } catch (e) { /* blocked */ }
    }, 500);
  }

  sharedCoverIds() {
    const byUrl = {};
    Object.keys(this.covers).forEach(id => {
      const url = this.covers[id];
      if (url) (byUrl[url] = byUrl[url] || []).push(id);
    });
    return Object.keys(byUrl)
      .filter(url => byUrl[url].length > 1)
      .reduce((all, url) => all.concat(byUrl[url]), []);
  }

  async migrateCovers() {
    let stored = 0;
    try { stored = +(localStorage.getItem(COVER_EPOCH_KEY) || 0); } catch (e) { return; }
    if (stored === COVER_EPOCH) return;

    const suspect = stored >= 3
      ? this.sharedCoverIds()
      : Object.keys(this.covers).filter(id => /gr-assets\.com/.test(this.covers[id]));
    suspect.forEach(id => { delete this.covers[id]; delete this.stage[id]; });
    this.saveCovers();
    try { localStorage.setItem(COVER_EPOCH_KEY, String(COVER_EPOCH)); } catch (e) { /* blocked */ }

    if (!window.bookshelfDB) return;
    await Promise.all(suspect.map(id => window.bookshelfDB.deleteCover(+id).catch(() => {})));
  }

  loadOfflineCovers() {
    if (!window.bookshelfDB || !window.memoryManager) return;
    window.bookshelfDB.getAllCovers().then(records => {
      const map = {};
      (records || []).forEach(r => {
        if (r && r.coverBlob) map[r.id] = window.memoryManager.createUrl(r.coverBlob);
      });
      this.offlineCovers = map;
      this.onChange();
    }).catch(() => {});
  }

  coverChain(raw) {
    const cands = [raw.isbn13, raw.isbn]
      .filter(x => x && String(x).length >= 10)
      .map(x => 'https://covers.openlibrary.org/b/isbn/' + x + '-M.jpg?default=false');
    const resolved = this.covers[raw.id];
    if (resolved) {
      if (/(^|\.)gr-assets\.com\//.test(resolved)) cands.unshift(resolved);
      else cands.push(resolved);
    }
    const chain = cands.map(u => this.sync.proxiedCover(u));
    if (resolved) chain.push(resolved);
    return chain;
  }

  coverUrlFor(raw) {
    const offlineUrl = this.offlineCovers[raw.id];
    if (offlineUrl) return { url: offlineUrl, hasCover: true };
    const chain = this.coverChain(raw);
    const idx = this.stage[raw.id] || 0;
    const url = idx < chain.length ? (chain[idx] || '') : '';
    return { url, hasCover: !!url };
  }

  markImageFailed(id) {
    const bk = (this.getBooks() || []).find(x => x.id === id);
    if (!bk) return;
    const chain = this.coverChain(bk);
    const next = (this.stage[id] || 0) + 1;
    // Cap at chain.length so stage stops growing indefinitely once exhausted.
    this.stage[id] = Math.min(next, chain.length);
    this.saveCovers();
    if (!this.covers[id]) this.lookupCover(bk);
    clearTimeout(this._tick2);
    this._tick2 = setTimeout(() => this.onChange(), 100);
  }

  deleteBookCover(id) {
    if (this.offlineCovers[id]) {
      if (window.memoryManager) window.memoryManager.revokeUrl(this.offlineCovers[id]);
      delete this.offlineCovers[id];
    }
    delete this.covers[id];
    delete this.stage[id];
    this.saveCovers();
    if (window.bookshelfDB) window.bookshelfDB.deleteCover(id).catch(() => {});
  }

  setCover(id, url) {
    if (!url) return false;
    this.covers[id] = url;
    this.stage[id] = 0;
    this.saveCovers();
    return true;
  }

  // ── On-screen cover queue ───────────────────────────────────────────────
  requestVisible(books) {
    (books || []).forEach(b => {
      const noIsbn = !b.isbn13 && !b.isbn;
      const isbnKnownBad = (this.stage[b.id] || 0) > 0;
      if ((noIsbn || isbnKnownBad) && !this.covers[b.id]) this.lookupCover(b);
      this.maybeCacheCoverOffline(b);
    });
  }

  lookupCover(b) {
    if (this.requested.has(b.id)) return;
    this.requested.add(b.id);
    this.queue.push(b);
    this.pump();
  }

  pump() {
    while (this.inflight < 4 && this.queue.length) {
      const b = this.queue.shift();
      this.inflight++;
      const ac = new AbortController();
      let done = false;
      const release = () => {
        if (done) return;
        done = true;
        this.inflight--;
        this.pump();
      };
      const timer = setTimeout(() => { ac.abort(); release(); }, 9000);
      this.resolveCover(b, ac.signal)
        .then(url => {
          if (!this.setCover(b.id, url)) return;
          clearTimeout(this._tick);
          this._tick = setTimeout(() => this.onChange(), 150);
        })
        .catch(() => {})
        .then(() => { clearTimeout(timer); release(); });
    }
  }

  resolveCover(b, signal) {
    return this.sync.metaFetch('/meta/cover', {
      isbn: b.isbn13 || b.isbn || '',
      title: b.title,
      author: b.author
    }, signal).then(d => (d && d.coverUrl) || this.coverFromOpenLibrary(b, signal));
  }

  coverFromOpenLibrary(b, signal) {
    const url = 'https://openlibrary.org/search.json?limit=1&fields=cover_i&title='
      + encodeURIComponent(String(b.title ?? '').replace(/[:(].*$/, '').trim())
      + (b.author ? '&author=' + encodeURIComponent(String(b.author).split(',')[0]) : '');
    return fetch(url, { signal }).then(r => r.json()).then(j => {
      const cid = j && j.docs && j.docs[0] && j.docs[0].cover_i;
      return cid ? 'https://covers.openlibrary.org/b/id/' + cid + '-M.jpg' : '';
    }).catch(() => '');
  }

  maybeCacheCoverOffline(b) {
    if (!window.fetchImageBlob || !window.bookshelfDB) return;
    if (this.offlineCovers[b.id] || this.cachingCovers.has(b.id)) return;
    const { hasCover, url } = this.coverUrlFor(b);
    if (!hasCover || !url) return;
    this.cachingCovers.add(b.id);
    return window.fetchImageBlob(url)
      .then(blob => window.bookshelfDB.saveCover(b.id, blob).then(() => {
        this.offlineCovers[b.id] = window.memoryManager.createUrl(blob);
        this.onChange();
      }))
      .catch(() => {})
      .then(() => this.cachingCovers.delete(b.id));
  }

  // ── Bulk backfill ───────────────────────────────────────────────────────
  backfillCovers() {
    const bf = this.backfill;
    if (bf.running) { bf.cancel = true; this.onChange(); return; }

    const todo = (this.getBooks() || []).filter(b => !this.offlineCovers[b.id]);
    if (!todo.length) { this.onNotify('Every book already has its cover saved'); return; }

    Object.assign(bf, { running: true, cancel: false, done: 0, failed: 0, total: todo.length });
    this.onChange();

    let next = 0;
    const worker = async () => {
      while (!bf.cancel && next < todo.length) {
        const b = todo[next++];
        try {
          if (!this.covers[b.id]) this.setCover(b.id, await this.resolveCover(b));
          await this.maybeCacheCoverOffline(b);
          if (!this.offlineCovers[b.id]) bf.failed++;
        } catch (e) {
          bf.failed++;
        }
        bf.done++;
        clearTimeout(this._bfTick);
        this._bfTick = setTimeout(() => this.onChange(), 220);
      }
    };

    Promise.all([worker(), worker(), worker()]).then(() => {
      const stopped = bf.cancel;
      bf.running = false;
      bf.cancel = false;
      this.onChange();
      this.onNotify(stopped
        ? 'Stopped — ' + bf.done + ' of ' + bf.total + ' done'
        : 'Covers done — ' + (bf.done - bf.failed) + ' of ' + bf.total
          + (bf.failed ? ', ' + bf.failed + ' not found' : ''));
    });
  }

  // ── Release-year / series lookup sweep ──────────────────────────────────
  needsInfo(b) {
    if (this.infoRequested.has(b.id)) return false;
    if (b.series && (b.year || b.yearSet)) return false;
    const e = metaForBook(this.meta, b);
    if (!e) return true;
    const age = Date.now() - e.at;
    const hasCode = this.sync.isValidCode(this.sync.code);
    if ((e.src === 'partial' || (e.src === 'ol' && hasCode)) && age > 24 * 3600 * 1000) return true;
    return !e.y && age > 14 * 24 * 3600 * 1000;
  }

  scheduleInfoSweep() {
    if (!this.isReady() || this.info.running || Date.now() < (this._sweepPausedUntil || 0)) return;
    clearTimeout(this._sweepTimer);
    this._sweepTimer = setTimeout(() => this.sweepInfo(), 2500);
  }

  sweepInfo() {
    if (this.info.running || !this.isReady()) return;
    const todo = (this.getBooks() || []).filter(b => this.needsInfo(b))
      .sort((a, b) => (seriesInfoFor(b, this.meta).name ? 1 : 0) - (seriesInfoFor(a, this.meta).name ? 1 : 0));
    if (!todo.length) return;
    Object.assign(this.info, { running: true, done: 0, total: todo.length });
    this.onChange();

    let next = 0;
    let fails = 0;
    const worker = async () => {
      while (next < todo.length && fails < 4) {
        const b = todo[next++];
        this.infoRequested.add(b.id);
        const answered = await this.resolveInfo(b).catch(() => false);
        fails = answered ? 0 : fails + 1;
        this.info.done++;
        clearTimeout(this._infoTick);
        this._infoTick = setTimeout(() => this.onChange(), 300);
      }
    };

    Promise.all([worker(), worker()]).then(() => {
      this.info.running = false;
      if (fails >= 4) {
        todo.slice(next).forEach(b => this.infoRequested.delete(b.id));
        this._sweepRetries = (this._sweepRetries || 0) + 1;
        const wait = this._sweepRetries <= 3 ? this._sweepRetries * 120000 : 1e12;
        this._sweepPausedUntil = Date.now() + wait;
        clearTimeout(this._sweepResume);
        if (wait < 1e12) this._sweepResume = setTimeout(() => this.scheduleInfoSweep(), wait + 100);
      }
      this.saveMeta();
      this.onChange();
    });
  }

  resolveInfo(b) {
    const t = timeoutSignal(14000);
    const keep = (year, series, no, src) => {
      this.meta[b.id] = { t: b.title, y: year || 0, s: series || '', n: no == null ? null : no, at: Date.now(), src };
      this.metaVersion++;
      this.saveMeta();
      return true;
    };
    return this.sync.metaFetch('/meta/info', { title: b.title, author: b.author }, t.signal)
      .then(d => {
        if (d && typeof d === 'object' && 'series' in d) {
          if (d.partial) { keep(d.year, d.series, d.seriesNo, 'partial'); return !d.empty; }
          return keep(d.year, d.series, d.seriesNo, 'worker');
        }
        return this.yearFromOpenLibrary(b, t.signal).then(y => (y == null ? false : keep(y, '', null, 'ol')));
      })
      .then(ok => { t.clear(); return ok; }, () => { t.clear(); return false; });
  }

  yearFromOpenLibrary(b, signal) {
    const url = 'https://openlibrary.org/search.json?limit=5&fields=title,author_name,first_publish_year&title='
      + encodeURIComponent(String(b.title || '').replace(/[:(].*$/, '').trim())
      + (b.author ? '&author=' + encodeURIComponent(String(b.author).split(',')[0]) : '');
    const want = plainTitle(b.title);
    const surname = (plainTitle(String(b.author || '').split(',')[0]).split(' ').pop() || '');
    return fetch(url, { signal }).then(r => r.json()).then(j => {
      const hit = ((j && j.docs) || []).find(d => d.first_publish_year && plainTitle(d.title) === want
        && (!surname || (d.author_name || []).some(a => plainTitle(a).split(' ').includes(surname))));
      return hit ? hit.first_publish_year : 0;
    }).catch(() => null);
  }

  cleanup() {
    clearTimeout(this._sweepTimer);
    clearTimeout(this._sweepResume);
    clearTimeout(this._saveMeta);
    clearTimeout(this._saveCovers);
    clearTimeout(this._tick);
    clearTimeout(this._tick2);
    clearTimeout(this._infoTick);
    clearTimeout(this._bfTick);
  }
}
