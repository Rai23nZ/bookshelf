// Thin UI controller wrapping domain, csv, sync, and covers services.

class Component extends DCLogic {
  state = {
    books: null,
    screen: 'library',
    shelf: 'read',
    selId: null,
    listKey: null,
    railKey: null,
    query: '',
    searchScope: 'shelf',
    limit: 24,
    goal: 60,
    progress: {},
    lastProgressId: null,
    toast: '',
    readDays: [],
    syncCode: '',
    syncStatus: '',
    syncUrl: '',
    lastSync: null,
    syncConflict: null,
    deleteTarget: null,
    addTab: 'search',
    addQuery: '',
    addExternal: [],
    addExternalLoading: false,
    mTitle: '',
    mAuthor: '',
    mIsbn: '',
    mShelf: 'to-read',
    csvMode: 'merge'
  };

  navStack = [];
  pendingScroll = 0;
  pendingRails = null;
  extReqId = 0;
  lastScreen = 'library';
  _ready = false;
  _catalog = null;
  _visible = [];
  _listMissing = false;
  _seriesCache = { booksRef: null, metaVer: -1, value: [] };
  _statsCache = { booksRef: null, year: '', value: null };

  constructor(props) {
    super(props);
    this.sync = new SyncService();
    this.media = new CoversService(this.sync, {
      onChange: () => this.forceUpdate(),
      onNotify: msg => this.say(msg),
      getBooks: () => this.state.books,
      isReady: () => this._ready
    });
  }

  // ── Persistence ─────────────────────────────────────────────────────────
  snapshot() {
    return buildSnapshot(this.state);
  }

  saveLocal() {
    if (!this.props.persist || !this._ready) return;
    const { books } = this.state;
    if (!books || !books.length) return;
    try { localStorage.setItem(STORE_KEY, JSON.stringify(this.snapshot())); } catch (e) { /* blocked */ }
  }

  loadLocal(books) {
    if (!this.props.persist) return null;
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      return mergeSnapshot(books, JSON.parse(raw));
    } catch (e) { return null; }
  }

  scheduleSave() {
    clearTimeout(this._save);
    this._save = setTimeout(() => this.saveLocal(), SAVE_DEBOUNCE_MS);
  }

  flushSave() {
    clearTimeout(this._save);
    this.saveLocal();
  }

  // ── Backup / restore / CSV ──────────────────────────────────────────────
  doBackup() {
    const payload = {
      app: 'bookshelf',
      kind: 'backup',
      v: 1,
      exportedAt: new Date().toISOString(),
      data: this.snapshot()
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'bookshelf-backup-' + todayKey() + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    this.say('Backup downloaded — ' + (this.state.books || []).length + ' books');
  }

  restoreSnapshot(d, whence, opts) {
    if (!d || !Array.isArray(d.slim)) { this.say('That file is not a Bookshelf backup'); return false; }
    if (!this._catalog) { this.say('Still loading — try again in a moment'); return false; }
    this.setState(mergeSnapshot(this._catalog, d));
    this.say('Restored from ' + whence + ' — ' + d.slim.length + ' books');
    if (!opts || !opts.skipPush) this.scheduleSyncPush();
    return true;
  }

  onRestoreFile(e) {
    const input = e.target;
    const file = input && input.files && input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let parsed;
      try { parsed = JSON.parse(String(reader.result)); } catch (err) { this.say('Could not read that file'); return; }
      this.restoreSnapshot(parsed && parsed.data ? parsed.data : parsed, 'file');
    };
    reader.onerror = () => this.say('Could not read that file');
    reader.readAsText(file);
    // Allow picking the same file again after editing it.
    input.value = '';
  }

  importCsv(text) {
    if (!this._catalog) { this.say('Still loading — try again in a moment'); return false; }
    const r = buildCsvSlim(this._catalog, text);
    if (r.error) { this.say(r.error); return false; }
    const ok = this.restoreSnapshot({
      v: 1, slim: r.slim, progress: {}, goal: this.state.goal, shelf: this.state.shelf,
      lastProgressId: null, readDays: this.state.readDays || []
    }, 'CSV file');
    if (ok) this.say(csvResultMsg(r, ''));
    return ok;
  }

  mergeCsv(text) {
    if (!this._catalog) { this.say('Still loading — try again in a moment'); return false; }
    const extras = (this.state.books || []).filter(b => b._new);
    const r = buildCsvSlim(this._catalog, text, extras);
    if (r.error) { this.say(r.error); return false; }
    const byId = {};
    r.slim.forEach(x => { byId[x.id] = x; });
    const newExtras = r.slim.filter(x => x._new).map(x => x._new);
    const books = (this.state.books || []).map(b => byId[b.id]
      ? { ...b, myRating: byId[b.id].myRating, shelf: byId[b.id].shelf, dateRead: byId[b.id].dateRead, note: byId[b.id].note || '' }
      : b);
    this.setState({ books: [...newExtras, ...books] });
    this.scheduleSyncPush();
    this.say(csvResultMsg(r, ' — rest of your shelf untouched'));
    return true;
  }

  onImportCsvFile(e) {
    const input = e.target;
    const file = input && input.files && input.files[0];
    if (!file) return;
    const mode = this.state.csvMode === 'replace' ? 'replace' : 'merge';
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result);
      if (mode === 'replace') this.importCsv(text); else this.mergeCsv(text);
    };
    reader.onerror = () => this.say('Could not read that file');
    reader.readAsText(file);
    input.value = '';
  }

  exportCsv() {
    const csv = formatExportCsv(this.state.books || [], b => seriesTextFor(b, this.media.meta));
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'goodreads_import.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    this.say('goodreads_import.csv — ' + (this.state.books || []).length + ' books saved');
  }

  // ── Cloud sync & conflict dialog ────────────────────────────────────────
  scheduleSyncPush() {
    if (!this.sync.isValidCode(this.state.syncCode) || !this._ready) return;
    // Never keep auto-pushing while an unresolved conflict is active.
    if (this.state.syncConflict) return;
    clearTimeout(this._syncPushTimer);
    this._syncPushTimer = setTimeout(() => this.syncPush({ auto: true }), AUTO_SYNC_DEBOUNCE_MS);
  }

  openConflictDialog(info) {
    this.setState({
      syncConflict: info,
      syncStatus: 'Sync conflict — cloud has a newer version.'
    });
    requestAnimationFrame(() => {
      const dlg = document.getElementById('sync-conflict-dialog');
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    });
  }

  closeDialog(id) {
    const dlg = document.getElementById(id);
    if (dlg && dlg.open && typeof dlg.close === 'function') dlg.close();
  }

  syncPush(opts) {
    const o = opts || {};
    const code = (this.state.syncCode || '').trim();
    if (!this.sync.isValidCode(code)) {
      if (!o.auto) this.setState({ syncStatus: 'Enter a valid sync code first (16+ characters: A–Z, 0–9, _ or -).' });
      return;
    }
    if (!this._ready) {
      if (!o.auto) this.setState({ syncStatus: 'Still loading — try again in a moment.' });
      return;
    }
    this.setState({ syncStatus: 'Uploading…' });

    this.sync.push(this.snapshot(), code, { force: !!o.force }).then(res => {
      if (res && res.sent) {
        this.closeDialog('sync-conflict-dialog');
        this.setState({ ...this.sync.noteSync('upload', res.updatedAt), syncConflict: null });
      } else if (res && res.conflict) {
        this.openConflictDialog({
          serverUpdatedAt: res.serverUpdatedAt || null,
          serverBooks: res.serverBooks || 0
        });
      } else if (res && res.offline) {
        this.setState({ syncStatus: 'Offline — queued, will upload when you are back online.' });
      } else if (res && res.queued) {
        this.setState({ syncStatus: 'Upload failed (' + res.error + ') — queued, will retry automatically.' });
      } else {
        this.setState({ syncStatus: 'Upload failed — ' + ((res && res.error) || 'unknown error') });
      }
    });
  }

  syncPull() {
    const code = (this.state.syncCode || '').trim();
    if (!this.sync.isValidCode(code)) {
      this.setState({ syncStatus: 'Enter a valid sync code first (16+ characters: A–Z, 0–9, _ or -).' });
      return;
    }
    this.setState({ syncStatus: 'Downloading…' });
    this.sync.pull(code).then(({ data, updatedAt }) => {
      if (this.restoreSnapshot(data, 'cloud', { skipPush: true })) {
        this.closeDialog('sync-conflict-dialog');
        this.setState({ ...this.sync.noteSync('download', updatedAt), syncConflict: null });
      } else {
        this.setState({ syncStatus: 'Stored data was not readable.' });
      }
    }).catch(err => {
      this.setState({ syncStatus: 'Download failed — ' + err.message });
    });
  }

  checkUpdate() {
    if (!navigator.onLine) { this.say('No connection — try again when you are online'); return; }
    this.say('Checking for an update…');
    const jobs = [fetch('./index.html', { cache: 'reload' }).catch(() => {})];
    if ('serviceWorker' in navigator) {
      jobs.push(navigator.serviceWorker.getRegistrations()
        .then(rs => Promise.all(rs.map(r => r.update().catch(() => {}))))
        .catch(() => {}));
    }
    Promise.all(jobs).then(() => setTimeout(() => location.reload(), 300));
  }

  // ── External book search ────────────────────────────────────────────────
  searchOpenLibrary(q, signal) {
    const url = 'https://openlibrary.org/search.json?limit=8&fields=title,author_name,isbn,cover_i,number_of_pages_median&q=' + encodeURIComponent(q);
    return fetch(url, { signal }).then(r => r.json()).then(j => ((j && j.docs) || []).map(d => ({
      title: d.title || 'Untitled',
      author: (d.author_name && d.author_name[0]) || 'Unknown',
      isbn: (d.isbn || [])[0] || '',
      isbn13: (d.isbn || []).find(x => String(x).length === 13) || '',
      pages: d.number_of_pages_median || null,
      avgRating: null,
      coverUrl: d.cover_i ? 'https://covers.openlibrary.org/b/id/' + d.cover_i + '-M.jpg' : '',
      source: 'openlibrary'
    }))).catch(() => []);
  }

  searchExternal(query) {
    const q = query.trim();
    const myReq = ++this.extReqId;
    if (!q) { this.setState({ addExternal: [], addExternalLoading: false }); return; }
    this.setState({ addExternalLoading: true });

    const t = timeoutSignal(8000);
    const settle = results => {
      t.clear();
      if (myReq !== this.extReqId) return;
      this.setState({ addExternal: results, addExternalLoading: false });
    };

    this.sync.metaFetch('/meta/search', { q, limit: 8 }, t.signal)
      .then(d => (d && Array.isArray(d.results) ? d.results : this.searchOpenLibrary(q, t.signal)))
      .then(settle)
      .catch(() => settle([]));
  }

  // ── Destructive delete via native <dialog> ──────────────────────────────
  requestDeleteBook(id) {
    const book = (this.state.books || []).find(x => x.id === id);
    if (!book) return;
    this.setState({ deleteTarget: { id: book.id, title: book.title } });
    requestAnimationFrame(() => {
      const dlg = document.getElementById('confirm-delete-dialog');
      if (dlg && typeof dlg.showModal === 'function' && !dlg.open) dlg.showModal();
    });
  }

  confirmDeleteBook() {
    const target = this.state.deleteTarget;
    if (!target) return;
    const id = target.id;
    const title = target.title;
    const progress = { ...this.state.progress };
    delete progress[id];
    this.media.deleteBookCover(id);
    this.closeDialog('confirm-delete-dialog');
    this.setState({
      books: (this.state.books || []).filter(x => x.id !== id),
      progress,
      selId: null,
      deleteTarget: null
    });
    this.scheduleSyncPush();
    this.goBack();
    this.say('“' + title + '” removed');
  }

  // ── Lifecycle & navigation ──────────────────────────────────────────────
  componentDidMount() {
    this.media.loadAll();
    const loaded = this.sync.load();
    const patch = { syncUrl: loaded.syncUrl };
    if (loaded.code) patch.syncCode = loaded.code;
    if (loaded.lastSync) patch.lastSync = loaded.lastSync;
    this.setState(patch);
    this.awaitCatalog(0);

    const outbox = window.bookshelfSync;
    if (outbox) {
      this._unsubSync = outbox.subscribe(ev => {
        if (ev && ev.conflict) {
          this.openConflictDialog({
            serverUpdatedAt: ev.serverUpdatedAt || null,
            serverBooks: ev.serverBooks || 0
          });
        } else if (ev && ev.kind) {
          this.setState({ ...this.sync.noteSync(ev.kind, ev.updatedAt), syncStatus: ev.status, syncConflict: null });
        } else {
          this.setState({ syncStatus: (ev && ev.status) || ev });
        }
      });
      outbox.hasPending().then(pending => {
        if (pending) this.setState({ syncStatus: 'An upload is queued — it will go out when you are online.' });
      });
      outbox.flush();
    }

    this._onHide = () => { if (document.visibilityState === 'hidden') this.flushSave(); };
    this._onPageHide = () => this.flushSave();
    this._onPopState = () => this.popNav();
    this._onDeleteClose = () => {
      const dlg = document.getElementById('confirm-delete-dialog');
      if (!dlg) return;
      const val = dlg.returnValue;
      dlg.returnValue = '';
      if (val === 'delete') this.confirmDeleteBook();
      else this.setState({ deleteTarget: null });
    };
    this._onConflictClose = () => {
      const dlg = document.getElementById('sync-conflict-dialog');
      if (!dlg) return;
      const val = dlg.returnValue;
      dlg.returnValue = '';
      if (val === 'download') this.syncPull();
      else if (val === 'overwrite') this.syncPush({ force: true });
      else if (val === 'backup') this.doBackup();
    };

    document.addEventListener('visibilitychange', this._onHide);
    window.addEventListener('pagehide', this._onPageHide);
    window.addEventListener('beforeunload', this._onPageHide);
    window.addEventListener('popstate', this._onPopState);

    requestAnimationFrame(() => {
      const del = document.getElementById('confirm-delete-dialog');
      if (del) del.addEventListener('close', this._onDeleteClose);
      const cf = document.getElementById('sync-conflict-dialog');
      if (cf) cf.addEventListener('close', this._onConflictClose);
    });
  }

  componentWillUnmount() {
    this.media.cleanup();
    clearTimeout(this._syncPushTimer);
    clearTimeout(this._extTimer);
    clearTimeout(this._progressCommitTimer);
    clearTimeout(this._t);
    this.flushSave();
    if (this._unsubSync) this._unsubSync();
    document.removeEventListener('visibilitychange', this._onHide);
    window.removeEventListener('pagehide', this._onPageHide);
    window.removeEventListener('beforeunload', this._onPageHide);
    window.removeEventListener('popstate', this._onPopState);
    const del = document.getElementById('confirm-delete-dialog');
    if (del && this._onDeleteClose) del.removeEventListener('close', this._onDeleteClose);
    const cf = document.getElementById('sync-conflict-dialog');
    if (cf && this._onConflictClose) cf.removeEventListener('close', this._onConflictClose);
  }

  componentDidUpdate() {
    this.media.requestVisible(this._visible);
    this.media.scheduleInfoSweep();
    if (this._listMissing && this._ready) { this._listMissing = false; this.goBack(); }
    this.scheduleSave();
    this.resetScrollOnScreenChange();
  }

  awaitCatalog(attempt) {
    const local = typeof window !== 'undefined' && window.__BOOKS;
    if (local && local.length) { this.hydrate(local); return; }
    if (attempt < 100) { setTimeout(() => this.awaitCatalog(attempt + 1), 50); return; }
    fetch('books.json').then(r => r.json()).then(list => this.hydrate(list)).catch(() => this.setState({ loadFailed: true }));
  }

  hydrate(list) {
    const books = list.map((b, i) => ({
      ...b,
      id: i,
      note: '',
      title: String(b.title ?? '').trim() || 'Untitled',
      author: String(b.author ?? '').trim() || 'Unknown',
      series: String(b.series ?? '')
    }));
    const progress = {};
    books.filter(b => b.shelf === 'currently-reading').forEach((b, i) => {
      progress[b.id] = [62, 38, 81, 24, 55, 13][i % 6];
    });
    const saved = this.loadLocal(books);
    this._catalog = books;
    this._ready = true;
    this.setState(saved
      ? { ...saved, progress: { ...progress, ...saved.progress } }
      : { books, progress });
  }

  getScroller() {
    if (typeof document === 'undefined') return null;
    return document.querySelector('[data-scroll-root]')
      || [...document.querySelectorAll('div')].find(d => d.style.overflow === 'auto' && d.style.flex)
      || null;
  }

  resetScrollOnScreenChange() {
    const scr = this.state.screen;
    if (scr === this.lastScreen) return;
    this.lastScreen = scr;
    const el = this.getScroller();
    if (!el) return;
    const target = this.pendingScroll || 0;
    const rails = this.pendingRails;
    this.pendingScroll = 0;
    this.pendingRails = null;
    el.scrollTop = target;
    this.restoreRails(rails);
    if (target || rails) requestAnimationFrame(() => {
      if (el.scrollTop < target) el.scrollTop = target;
      this.restoreRails(rails);
    });
  }

  restoreRails(rails) {
    if (!rails) return;
    document.querySelectorAll('[data-rail]').forEach(el => {
      const want = rails[el.getAttribute('data-rail')];
      if (want && el.scrollLeft < want) el.scrollLeft = want;
    });
  }

  navSnapshot() {
    const s = this.state;
    return { screen: s.screen, selId: s.selId, listKey: s.listKey, railKey: s.railKey, shelf: s.shelf, addTab: s.addTab };
  }

  railOffsets() {
    if (typeof document === 'undefined') return {};
    const out = {};
    document.querySelectorAll('[data-rail]').forEach(el => {
      if (el.scrollLeft) out[el.getAttribute('data-rail')] = el.scrollLeft;
    });
    return out;
  }

  navEntry() {
    const el = this.getScroller();
    return { patch: this.navSnapshot(), scrollTop: el ? el.scrollTop : 0, rails: this.railOffsets() };
  }

  pushScreen(patch) {
    this.navStack.push(this.navEntry());
    try { window.history.pushState({ bookshelfDepth: this.navStack.length }, ''); } catch (e) { /* unavailable */ }
    this.setState(patch);
  }

  popNav() {
    const prev = this.navStack.pop();
    if (!prev) return;
    this.pendingScroll = prev.scrollTop || 0;
    this.pendingRails = prev.rails || null;
    this.setState(prev.patch);
  }

  goBack() {
    try { window.history.back(); } catch (e) { this.popNav(); }
  }

  goTab(id) {
    if (this.state.screen === id) return;
    const rootEntry = () => {
      const base = this.navStack[0];
      return { ...base, patch: { ...base.patch, screen: ROOT_SCREEN } };
    };
    if (id === ROOT_SCREEN) {
      if (!this.navStack.length) { this.setState({ screen: id }); return; }
      this.navStack = [rootEntry()];
      this.goBack();
      return;
    }
    if (!this.navStack.length) { this.pushScreen({ screen: id }); return; }
    this.navStack = [rootEntry()];
    this.setState({ screen: id });
  }

  withReadDay(patch) {
    const today = todayKey();
    const days = this.state.readDays || [];
    return days.includes(today) ? patch : { ...patch, readDays: [...days, today] };
  }

  say(msg) {
    clearTimeout(this._t);
    this.setState({ toast: msg });
    this._t = setTimeout(() => this.setState({ toast: '' }), 2400);
  }

  // ── Memoized selectors ──────────────────────────────────────────────────
  getSeriesGroups(books) {
    const c = this._seriesCache;
    if (c.booksRef === books && c.metaVer === this.media.metaVersion) return c.value;
    const value = buildSeries(books, this.media.meta);
    this._seriesCache = { booksRef: books, metaVer: this.media.metaVersion, value };
    return value;
  }

  getYearStats(books, statsYear) {
    const c = this._statsCache;
    if (c.booksRef === books && c.year === statsYear && c.value) return c.value;
    const byYear = {};
    const monthCounts = new Array(12).fill(0);
    let totalRead = 0;
    for (const b of books) {
      if (b.shelf !== 'read') continue;
      totalRead++;
      if (!b.dateRead) continue;
      const y = b.dateRead.slice(0, 4);
      byYear[y] = (byYear[y] || 0) + 1;
      if (y === statsYear) monthCounts[+b.dateRead.slice(5, 7) - 1]++;
    }
    const value = { byYear, monthCounts, totalRead };
    this._statsCache = { booksRef: books, year: statsYear, value };
    return value;
  }

  deco(raw) {
    const title = String(raw.title ?? 'Untitled');
    const author = String(raw.author ?? 'Unknown');
    const { url, hasCover } = this.media.coverUrlFor(raw);
    const short = title.length > 42 ? title.slice(0, 40).trim() + '…' : title;
    const seriesText = seriesTextFor(raw, this.media.meta);
    return {
      id: raw.id,
      title,
      short,
      author,
      authorShort: author.length > 24 ? author.split(',')[0] : author,
      series: seriesText,
      hasSeries: !!seriesText,
      ph: phForTitle(title),
      hasCover,
      coverUrl: url,
      coverAlt: 'Cover of ' + title,
      rated: raw.myRating > 0,
      coverBoxCls: raw.myRating > 0 ? 'cover-box has-rating' : 'cover-box',
      searchCoverCls: raw.myRating > 0 ? 'cover-box is-lg has-rating' : 'cover-box is-lg',
      rating: raw.myRating ? raw.myRating.toFixed(1) : '—',
      ratingLong: raw.myRating ? raw.myRating.toFixed(1) : 'Not rated',
      ratingNum: raw.myRating || 0,
      ratingRounded: Math.round(raw.myRating || 0),
      ratingPct: ((raw.myRating || 0) / 5 * 100) + '%',
      open: () => this.pushScreen({ screen: 'book', selId: raw.id })
    };
  }

  pillClass(on) {
    return on ? 'pill is-active' : 'pill';
  }

  // ── View model ──────────────────────────────────────────────────────────
  renderVals() {
    const s = this.state;
    const books = s.books || [];
    const booksById = new Map(books.map(b => [b.id, b]));
    const sel = booksById.get(s.selId);

    const q = s.query.trim().toLowerCase();
    const searchAll = !!q && s.searchScope === 'all';
    let pool = searchAll ? books.slice() : books.filter(b => b.shelf === s.shelf);
    if (q) pool = pool.filter(b => (b.title + ' ' + b.author).toLowerCase().includes(q));
    const flat = pool.slice(0, s.limit).map(b => this.deco(b));

    const readingRaw = books.filter(b => b.shelf === 'currently-reading');
    let reading = readingRaw.map(b => {
      const d = this.deco(b);
      const pct = s.progress[b.id] ?? 0;
      const pages = b.pages || 320;
      return {
        ...d,
        pctNum: pct,
        pct: pct + '%',
        progressLabel: 'page ' + Math.round(pages * pct / 100) + ' of ' + pages,
        sliderId: 'prog-' + b.id,
        sliderLabel: 'Reading progress for ' + d.short,
        onProgress: e => {
          const val = +e.target.value;
          this.setState(this.withReadDay({
            progress: { ...this.state.progress, [b.id]: val }
          }));
          this.scheduleSyncPush();
          this._activeDrag = b.id;
          clearTimeout(this._progressCommitTimer);
          this._progressCommitTimer = setTimeout(() => {
            this._activeDrag = null;
            this.setState({ lastProgressId: b.id });
          }, 2000);
        },
        finish: () => {
          const today = todayKey();
          this.setState(this.withReadDay({
            books: books.map(x => x.id === b.id ? { ...x, shelf: 'read', dateRead: today, readCount: (x.readCount || 0) + 1 } : x),
            progress: { ...this.state.progress, [b.id]: 100 },
            lastProgressId: null
          }));
          this.scheduleSyncPush();
          this.pushScreen({ screen: 'book', selId: b.id });
          this.say('Finished — moved to Read, dated today');
        }
      };
    });

    if (this._activeDrag && this._frozenOrder) {
      const byId = new Map(reading.map(b => [b.id, b]));
      const known = this._frozenOrder
        .filter(id => byId.has(id))
        .map(id => { const row = byId.get(id); byId.delete(id); return row; });
      reading = known.concat([...byId.values()]);
    } else {
      reading.sort((a, b) => {
        if (a.id === s.lastProgressId) return -1;
        if (b.id === s.lastProgressId) return 1;
        return b.pctNum - a.pctNum;
      });
      this._frozenOrder = reading.map(b => b.id);
    }
    const now = reading.find(b => b.id === s.lastProgressId) || reading[0] || null;

    const statsYear = String(new Date().getFullYear());
    const { byYear, monthCounts, totalRead } = this.getYearStats(books, statsYear);
    const yearKeys = Object.keys(byYear).sort().reverse();
    const maxYear = Math.max(1, ...Object.values(byYear));
    const years = yearKeys.map(y => ({
      year: y,
      count: byYear[y],
      w: (byYear[y] / maxYear * 100) + '%',
      bg: y === statsYear ? 'var(--color-accent)' : 'var(--color-accent-2-500)'
    }));

    const today = todayKey();
    const streak = readingStreak(s.readDays, today);
    const streakToday = (s.readDays || []).includes(today);
    const longest = longestStreakInYear(s.readDays, statsYear);
    const bestStreak = Math.max(longest.length, streak);
    const atPersonalBest = streak > 0 && streak >= bestStreak;

    const maxMonth = Math.max(1, ...monthCounts);
    const months = monthCounts.map((c, i) => ({
      label: MONTHS[i],
      count: c || '',
      h: Math.max(4, c / maxMonth * 74) + 'px',
      bg: c ? 'var(--color-accent)' : 'var(--color-neutral-300)'
    }));
    const yearCount = byYear[statsYear] || 0;

    const tier = tierFor(yearCount, s.goal);
    const heat = streakHeat(streak);
    const quarters = [0, 1, 2, 3].filter(qr => monthCounts.slice(qr * 3, qr * 3 + 3).some(c => c > 0)).length;
    const badges = buildBadges({ yearCount, goal: s.goal, bestStreak, quarters, totalRead }).map(b => ({
      ...b,
      cls: b.earned ? 'badge-card is-earned' : 'badge-card',
      iconBg: b.earned ? tier.fill : 'var(--color-neutral-300)',
      iconInk: b.earned ? tier.ink : 'var(--color-neutral-600)',
      barBg: b.earned ? 'var(--color-accent)' : 'var(--color-neutral-500)',
      icon: React.createElement('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 2.2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true'
      }, BADGE_ICONS[b.icon].map((d, i) => React.createElement('path', { key: i, d })))
    }));
    const earnedCount = badges.filter(b => b.earned).length;

    const wanted = books.filter(b => b.shelf === 'to-read');
    const SEG = { 'read': 'var(--color-accent)', 'currently-reading': 'var(--color-accent-300)' };
    const segBg = sh => SEG[sh] || 'var(--color-neutral-300)';
    const seriesGroups = this.getSeriesGroups(books);

    const lists = seriesGroups.map(g => {
      const cur = g.items.find(it => it.b.shelf === 'currently-reading');
      const nextIt = cur || g.items.find(it => it.b.shelf !== 'read');
      const nextShort = nextIt ? this.deco(nextIt.b).short + (nextIt.no != null ? ' · #' + nextIt.no : '') : '';
      return {
        title: g.name,
        progress: g.read + '/' + g.total,
        next: nextIt ? (cur ? 'Reading: ' : 'Next: ') + nextShort : 'Finished · all ' + g.total + ' read',
        ph: phForTitle(g.name),
        segs: g.items.map(it => ({ bg: segBg(it.b.shelf) })),
        open: () => this.pushScreen({ screen: 'list', listKey: g.key })
      };
    });

    const listGroup = seriesGroups.find(g => g.key === s.listKey) || null;
    this._listMissing = s.screen === 'list' && !listGroup;
    const listBooks = listGroup ? listGroup.items.map(it => {
      const d = this.deco(it.b);
      const pct = s.progress[it.b.id] ?? 0;
      const st = it.b.shelf === 'read'
        ? { label: 'Read' + (d.rated ? ' · ' + d.rating + ' / 5' : ' · unrated'), cls: 'status-tag is-read' }
        : it.b.shelf === 'currently-reading'
          ? { label: 'Reading · ' + pct + '%', cls: 'status-tag is-reading' }
          : { label: 'Want to read', cls: 'status-tag' };
      return {
        ...d,
        orderLabel: it.no != null ? '#' + it.no : '',
        byline: d.authorShort + (it.year && it.yearOk ? ' · ' + it.year : ''),
        statusLabel: st.label,
        statusCls: st.cls
      };
    }) : [];

    const selYear = sel ? seriesInfoFor(sel, this.media.meta).year : null;
    let selYearOdd = false;
    if (sel) seriesGroups.forEach(g => g.items.forEach(it => { if (it.b.id === sel.id && !it.yearOk) selYearOdd = true; }));

    const railYears = Object.keys(byYear).sort().reverse();
    const railGroups = [
      { key: 'reading', title: 'Reading now', full: readingRaw },
      { key: 'wanted', title: 'Waiting for you', full: wanted },
      ...railYears.map(y => ({
        key: 'year:' + y,
        title: y,
        full: books.filter(b => (b.dateRead || '').startsWith(y))
          .sort((a, b) => (b.dateRead || '').localeCompare(a.dateRead || ''))
      }))
    ].filter(g => g.full.length);

    const rails = railGroups.filter(g => g.key !== 'reading').map(g => ({
      key: g.key,
      title: g.title,
      count: g.full.length + (g.full.length === 1 ? ' book' : ' books'),
      books: g.full.slice(0, RAIL_PREVIEW).map(b => this.deco(b)),
      hasMore: g.full.length > RAIL_PREVIEW,
      moreCount: g.full.length - RAIL_PREVIEW,
      open: () => this.pushScreen({ screen: 'rail', railKey: g.key })
    }));

    const shelfGroups = SHELVES.map(sh => ({
      key: 'shelf:' + sh.id,
      title: sh.label,
      full: books.filter(b => b.shelf === sh.id)
        .sort((a, b) => (b.dateRead || b.dateAdded || '').localeCompare(a.dateRead || a.dateAdded || ''))
    }));
    const railGroup = [...railGroups, ...shelfGroups].find(g => g.key === s.railKey);
    const railBooks = railGroup ? railGroup.full.map(b => this.deco(b)) : [];

    const addQ = s.addQuery.trim().toLowerCase();
    const addResults = (addQ ? books.filter(b => (b.title + ' ' + b.author + ' ' + b.isbn13).toLowerCase().includes(addQ)) : books.slice(0, 6))
      .slice(0, 8).map(b => {
        const d = this.deco(b);
        return {
          ...d,
          addLabel: b.shelf === 'to-read' ? 'On list' : 'Add',
          add: () => {
            this.setState({ books: books.map(x => x.id === b.id ? { ...x, shelf: 'to-read' } : x) });
            this.scheduleSyncPush();
            this.say('“' + d.short + '” added to Want to read');
          }
        };
      });

    const addExternalResults = (s.addExternal || []).map(r => {
      const title = r.title || 'Untitled';
      const author = r.author || 'Unknown';
      const coverUrl = r.coverUrl
        || (r.isbn13 ? 'https://covers.openlibrary.org/b/isbn/' + r.isbn13 + '-M.jpg?default=false' : '');
      const short = title.length > 42 ? title.slice(0, 40).trim() + '…' : title;
      const authorShort = author.length > 24 ? author.split(',')[0] : author;
      return {
        title,
        short,
        authorShort,
        sourceLabel: SOURCE_LABELS[r.source] || '',
        ph: phForTitle(title),
        hasCover: !!coverUrl,
        coverUrl: this.sync.proxiedCover(coverUrl),
        coverAlt: 'Cover of ' + title,
        add: () => {
          const nb = {
            id: nextBookId(this.state.books),
            title,
            author,
            series: seriesLabel(r.series, r.seriesNo),
            year: r.year || null,
            isbn: r.isbn || '',
            isbn13: r.isbn13 || '',
            myRating: 0,
            avgRating: r.avgRating == null ? null : r.avgRating,
            pages: r.pages || null,
            dateRead: '',
            dateAdded: todayKey(),
            shelf: 'to-read',
            readCount: 0,
            note: '',
            _new: true
          };
          if (coverUrl) this.media.setCover(nb.id, coverUrl);
          this.setState({ books: [nb, ...this.state.books], addExternal: [], addQuery: '' });
          this.scheduleSyncPush();
          this.say('“' + title + '” added to Want to read');
        }
      };
    });

    const navDef = [
      { id: 'library', label: 'Shelf', icon: ICONS.shelf, fill: true },
      { id: 'reading', label: 'Reading', icon: ICONS.reading },
      { id: 'lists', label: 'Lists', icon: ICONS.lists },
      { id: 'export', label: 'Export', icon: ICONS.export }
    ];
    const activeNav = (s.screen === 'book' || s.screen === 'rail') ? 'library' : (s.screen === 'list' ? 'lists' : s.screen);
    const nav = navDef.map(n => {
      const on = activeNav === n.id;
      return {
        label: n.label,
        cls: on ? 'nav-btn is-active' : 'nav-btn',
        ariaCurrent: on ? 'page' : null,
        icon: React.createElement('svg', {
          width: 19, height: 19, viewBox: '0 0 24 24',
          fill: n.fill ? 'currentColor' : 'none', stroke: 'currentColor',
          strokeWidth: n.fill ? 0 : 2.3, strokeLinecap: 'round', strokeLinejoin: 'round',
          'aria-hidden': 'true'
        }, React.createElement('path', { d: n.icon })),
        go: () => this.goTab(n.id)
      };
    });

    const selD = sel ? this.deco(sel) : null;
    const seen = new Map();
    if (railGroup) railGroup.full.forEach(b => seen.set(b.id, b));
    if (listGroup) listGroup.items.forEach(it => seen.set(it.b.id, it.b));
    if (sel) seen.set(sel.id, sel);
    [...pool.slice(0, s.limit), ...readingRaw, ...wanted.slice(0, RAIL_PREVIEW)]
      .forEach(b => seen.set(b.id, b));
    rails.forEach(g => g.books.forEach(d => {
      const b = booksById.get(d.id);
      if (b) seen.set(b.id, b);
    }));
    this._visible = [...seen.values()].slice(0, VISIBLE_CAP);

    const full = !!this.props.fullscreen;
    const cf = s.syncConflict;
    const conflictText = cf
      ? 'Another device uploaded a newer shelf'
        + (cf.serverBooks ? ' (' + cf.serverBooks + ' books' : '')
        + (cf.serverUpdatedAt ? (cf.serverBooks ? ', ' : ' (') + new Date(cf.serverUpdatedAt).toLocaleString() : '')
        + ((cf.serverBooks || cf.serverUpdatedAt) ? ').' : '.')
        + ' Choose how to resolve it without losing your notes.'
      : '';

    return {
      devW: full ? '100%' : 412,
      devH: full ? '100dvh' : 892,
      bare: full,
      showRails: !q,
      flat,
      flatEmpty: !!q && flat.length === 0,
      isLibrary: s.screen === 'library',
      isBook: s.screen === 'book',
      isReading: s.screen === 'reading',
      isLists: s.screen === 'lists',
      isStats: s.screen === 'stats',
      isExport: s.screen === 'export',
      isList: s.screen === 'list',
      isRail: s.screen === 'rail',
      isAdd: s.screen === 'add',
      listBooks,
      listTitle: listGroup ? listGroup.name : '',
      listSubtitle: listGroup
        ? listGroup.read + ' of ' + listGroup.total + ' read' + (listGroup.reading ? ' · ' + listGroup.reading + ' reading' : '')
        : '',
      listSegs: listGroup ? listGroup.items.map(it => ({ bg: segBg(it.b.shelf) })) : [],
      hasLists: lists.length > 0,
      noLists: lists.length === 0,
      listsPending: this.media.info.running,
      listsPendingLabel: 'Looking up release dates · ' + this.media.info.done + ' of ' + this.media.info.total,
      backToLists: () => this.goBack(),
      railBooks,
      railTitle: railGroup ? railGroup.title : '',
      railSubtitle: railBooks.length + (railBooks.length === 1 ? ' book' : ' books'),
      todayLabel: new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' }),
      query: s.query,
      searchPlaceholder: 'Search ' + books.length + ' book' + (books.length === 1 ? '' : 's'),
      hasQuery: !!q,
      onQuery: e => {
        const v = e.target.value;
        this.setState(v.trim() ? { query: v, limit: 24 } : { query: v, limit: 24, searchScope: 'shelf' });
      },
      searchScopes: [
        { label: 'This shelf', cls: this.pillClass(!searchAll), go: () => this.setState({ searchScope: 'shelf' }) },
        { label: 'All ' + books.length + ' books', cls: this.pillClass(searchAll), go: () => this.setState({ searchScope: 'all' }) }
      ],
      tabs: SHELVES.map(sh => ({
        label: sh.label + ' ' + books.filter(b => b.shelf === sh.id).length,
        cls: 'pill',
        go: () => this.pushScreen({ shelf: sh.id, limit: 24, screen: 'rail', railKey: 'shelf:' + sh.id })
      })),
      rails,
      showNowCard: !!now,
      now,
      openNow: () => this.goTab('reading'),
      openStats: () => this.goTab('stats'),
      streak,
      streakBlurb: streak === 0
        ? 'Move a book’s progress today to start a streak.'
        : (streakToday
          ? 'Counting today. Keep it going tomorrow.'
          : 'Yesterday’s streak is still alive — record progress today to keep it.'),
      statsYear,
      streakUnit: streak === 1 ? 'day' : 'days',
      longestStreak: bestStreak,
      longestUnit: bestStreak === 1 ? 'day' : 'days',
      hasLongestRange: longest.length > 1,
      longestRange: fmtDayRange(longest.from, longest.to),
      atPersonalBest,
      streakNowCls: streak > 0 ? 'streak-tile is-live' : 'streak-tile',
      badges,
      badgeSummary: earnedCount + ' of ' + badges.length + ' earned',
      tierName: tier.name,
      tierFill: tier.fill,
      tierCore: tier.core,
      tierRing: tier.ring,
      tierInk: tier.ink,
      tierGlow: tier.glow,
      hasStreakBadge: !!heat,
      streakBadgeBg: heat ? heat.bg : 'transparent',
      streakBadgeInk: heat ? heat.ink : 'transparent',
      avatarTitle: tier.name + ' · ' + yearCount + ' of ' + s.goal + ' books in ' + statsYear
        + (streak > 0 ? ' · ' + streak + '-day streak' : ''),
      reading,
      readingSubtitle: reading.length + (reading.length === 1 ? ' book' : ' books') + ' on the go — drag to log where you are.',
      sel: selD ? {
        ...selD,
        dateReadLabel: fmtDate(sel.dateRead),
        dateAddedLabel: fmtDate(sel.dateAdded),
        pagesLabel: sel.pages || '—',
        yearText: selYear ? String(selYear) : '',
        yearHint: selYearOdd
          ? 'Doesn’t fit the other books in its series, so it is hidden there. Correct it if it is wrong.'
          : 'Year of first publication, found automatically. Change it only if it is wrong.',
        readCount: sel.readCount || 1,
        note: sel.note
      } : {},
      deleteBook: () => this.requestDeleteBook(s.selId),
      deleteDialogTitle: s.deleteTarget ? 'Remove “' + s.deleteTarget.title + '”?' : 'Remove this book?',
      onRating: e => {
        const v = +e.target.value;
        this.setState({ books: books.map(x => x.id === s.selId ? { ...x, myRating: v } : x) });
        this.scheduleSyncPush();
      },
      onNote: e => {
        const v = e.target.value;
        this.setState({ books: books.map(x => x.id === s.selId ? { ...x, note: v } : x) });
        this.scheduleSyncPush();
      },
      onYear: e => {
        const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
        const v = digits ? +digits : null;
        this.setState({ books: books.map(x => x.id === s.selId ? { ...x, year: v, yearSet: true } : x) });
        this.scheduleSyncPush();
      },
      onSeries: e => {
        const v = e.target.value;
        this.setState({ books: books.map(x => x.id === s.selId ? { ...x, series: v, seriesSet: true } : x) });
        this.scheduleSyncPush();
      },
      shelfPicker: SHELVES.map(sh => ({
        label: sh.label,
        cls: this.pillClass(sel && sel.shelf === sh.id),
        pick: () => {
          this.setState({ books: books.map(x => x.id === s.selId ? { ...x, shelf: sh.id } : x) });
          this.scheduleSyncPush();
          this.say('Moved to ' + sh.label);
        }
      })),
      back: () => this.goBack(),
      lists,
      years,
      months,
      yearCount,
      goal: s.goal,
      goalDeg: Math.min(360, yearCount / s.goal * 360) + 'deg',
      goalHeadline: yearCount >= s.goal ? 'Goal met — keep going.' : (s.goal - yearCount) + ' books to go this year',
      goalUp: () => { this.setState({ goal: s.goal + 5 }); this.scheduleSyncPush(); },
      goalDown: () => { this.setState({ goal: Math.max(5, s.goal - 5) }); this.scheduleSyncPush(); },
      countRead: books.filter(b => b.shelf === 'read').length,
      countReading: readingRaw.length,
      countToRead: wanted.length,
      exportMeta: books.length + ' rows · Goodreads column set · UTF-8',
      doExport: () => this.exportCsv(),
      doBackup: () => this.doBackup(),
      onRestoreFile: e => this.onRestoreFile(e),
      onImportCsvFile: e => this.onImportCsvFile(e),
      csvModes: [
        { label: 'Add to shelf', cls: this.pillClass(s.csvMode !== 'replace'), pick: () => this.setState({ csvMode: 'merge' }) },
        { label: 'Replace shelf', cls: this.pillClass(s.csvMode === 'replace'), pick: () => this.setState({ csvMode: 'replace' }) }
      ],
      csvModeHint: s.csvMode === 'replace'
        ? 'Rebuilds the whole shelf from this file. Anything not in it reverts to how it started.'
        : 'Matches rows to what is already on the shelf and updates those; unmatched rows are added.',
      syncCode: s.syncCode,
      syncStatus: s.syncStatus || this.sync.label(s.lastSync) || 'Not synced yet on this device.',
      syncBlurb: 'Auto-syncs edits to your cloud shelf with conflict checks so another device is never silently overwritten. Same code = same shelf.',
      hasSyncConflict: !!cf,
      conflictText,
      reopenConflict: () => { if (cf) this.openConflictDialog(cf); },
      onSyncCode: e => {
        const v = this.sync.setCode(e.target.value);
        this.setState({ syncCode: v, syncConflict: null });
      },
      genSyncCode: () => {
        const bytes = new Uint8Array(24);
        crypto.getRandomValues(bytes);
        const v = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
        this.sync.setCode(v);
        this.setState({ syncCode: v, syncConflict: null, syncStatus: 'New code generated — upload to start using it.' });
      },
      syncUrl: s.syncUrl,
      syncUrlPlaceholder: this.sync.defaultUrl,
      onSyncUrl: e => {
        const v = e.target.value.trim();
        this.sync.url = v;
        this.setState({ syncUrl: v });
      },
      syncPush: () => this.syncPush(),
      syncPull: () => this.syncPull(),
      coversMissing: books.filter(b => !this.media.offlineCovers[b.id]).length,
      coversTotal: books.length,
      backfillRunning: this.media.backfill.running,
      backfillIdle: !this.media.backfill.running,
      backfillLabel: this.media.backfill.running ? 'Stop' : 'Fetch all covers',
      backfillProgress: this.media.backfill.total
        ? this.media.backfill.done + ' / ' + this.media.backfill.total
          + (this.media.backfill.failed ? ' · ' + this.media.backfill.failed + ' not found' : '')
        : '',
      hasBackfillProgress: this.media.backfill.total > 0,
      doBackfill: () => this.media.backfillCovers(),
      buildId: BUILD_ID,
      updateBlurb: 'Reloads past the cache. Your shelf, notes and progress are untouched — they live in this device’s storage, not in the app file.',
      checkUpdate: () => this.checkUpdate(),
      openAdd: () => this.pushScreen({ screen: 'add' }),
      addTabs: [['search', 'Search'], ['manual', 'Manual']].map(([id, label]) => ({
        label, cls: this.pillClass(s.addTab === id), go: () => this.setState({ addTab: id })
      })),
      addSearch: s.addTab === 'search',
      addManual: s.addTab === 'manual',
      addQuery: s.addQuery,
      onAddQuery: e => {
        const v = e.target.value;
        this.setState({ addQuery: v });
        clearTimeout(this._extTimer);
        this._extTimer = setTimeout(() => this.searchExternal(v), 450);
      },
      addResults,
      hasAddQuery: !!addQ,
      addExternalResults,
      addExternalLoading: s.addExternalLoading,
      addExternalEmpty: !s.addExternalLoading && !!addQ && addExternalResults.length === 0,
      hideExtImg: e => { e.target.style.display = 'none'; },
      mTitle: s.mTitle,
      mAuthor: s.mAuthor,
      mIsbn: s.mIsbn,
      onMTitle: e => this.setState({ mTitle: e.target.value }),
      onMAuthor: e => this.setState({ mAuthor: e.target.value }),
      onMIsbn: e => this.setState({ mIsbn: e.target.value }),
      manualShelves: SHELVES.map(sh => ({
        label: sh.label, cls: this.pillClass(s.mShelf === sh.id), pick: () => this.setState({ mShelf: sh.id })
      })),
      saveManual: () => {
        if (!s.mTitle.trim()) { this.say('A title is required'); return; }
        const nb = {
          id: nextBookId(this.state.books),
          title: s.mTitle.trim(),
          author: s.mAuthor.trim() || 'Unknown',
          series: '',
          isbn: '',
          isbn13: s.mIsbn.trim(),
          myRating: 0,
          avgRating: null,
          pages: null,
          dateRead: s.mShelf === 'read' ? todayKey() : '',
          dateAdded: todayKey(),
          shelf: s.mShelf,
          readCount: s.mShelf === 'read' ? 1 : 0,
          note: '',
          _new: true
        };
        this.setState({ books: [nb, ...books], shelf: s.mShelf, mTitle: '', mAuthor: '', mIsbn: '' });
        this.scheduleSyncPush();
        this.goBack();
        this.say('“' + nb.title + '” added');
      },
      nav,
      toast: s.toast,
      hideImg: e => {
        e.target.style.display = 'none';
        const id = +e.target.dataset.bid;
        if (Number.isNaN(id)) return;
        this.media.markImageFailed(id);
      }
    };
  }
}
