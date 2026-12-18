// Pure domain helpers: dates, streaks, tiers, badges, series, snapshots, IDs.
// Zero DOM, network, or localStorage dependencies so everything here is
// directly unit-testable under Node.

function dayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.getFullYear() + '-' +
    String(d.getMonth() + 1).padStart(2, '0') + '-' +
    String(d.getDate()).padStart(2, '0');
}

function todayKey() {
  return dayKey(new Date());
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtDayRange(fromIso, toIso) {
  if (!fromIso || !toIso) return '';
  const from = new Date(fromIso + 'T00:00:00');
  const to = new Date(toIso + 'T00:00:00');
  const day = d => d.toLocaleDateString('en-GB', { day: 'numeric' });
  const dayMonth = d => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
  return from.getMonth() === to.getMonth()
    ? day(from) + '–' + dayMonth(to)
    : dayMonth(from) + '–' + dayMonth(to);
}

// AbortSignal.timeout(ms) with lightweight fallback for older Safari/WebViews.
function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), clear() {} };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  return { signal: ac.signal, clear() { clearTimeout(timer); } };
}

// ── Series helpers ────────────────────────────────────────────────────────
function seriesBase(raw) {
  return String(raw || '').replace(/#.*/, '').trim();
}

function seriesNum(raw) {
  const m = String(raw || '').match(/#\s*(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : null;
}

function seriesKey(name) {
  return String(name || '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
    .replace(/^the /, '').replace(/ series$/, '');
}

function seriesLabel(name, no) {
  return name ? name + (no != null ? ' #' + no : '') : '';
}

function seriesFromTitle(title) {
  const m = String(title || '').match(/\(([^()]+?),\s*#\s*([^()]+?)\)\s*$/);
  return m && /^\d+(\.\d+)?$/.test(m[2].trim()) ? m[1].trim() + ' #' + parseFloat(m[2]) : '';
}

function plainTitle(t) {
  return String(t || '').replace(/[(\[:].*$/, '').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^(the|a|an) /, '');
}

function phForTitle(title) {
  const h = String(title || '').split('').reduce((a, c) => a + c.charCodeAt(0), 0);
  return PH[h % PH.length];
}

// ── Reading streak ────────────────────────────────────────────────────────
function readingStreak(days, today) {
  if (!days || !days.length) return 0;
  const seen = new Set(days);
  const cursor = new Date(today + 'T00:00:00');
  if (!seen.has(today)) {
    cursor.setDate(cursor.getDate() - 1);
    if (!seen.has(dayKey(cursor))) return 0;
  }
  let n = 0;
  while (seen.has(dayKey(cursor))) {
    n++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return n;
}

function longestStreakInYear(days, year) {
  const prefix = String(year) + '-';
  const inYear = [...new Set(days || [])].filter(d => String(d).startsWith(prefix)).sort();
  if (!inYear.length) return { length: 0, from: '', to: '' };
  let best = { length: 1, from: inYear[0], to: inYear[0] };
  let runStart = inYear[0];
  let run = 1;
  for (let i = 1; i < inYear.length; i++) {
    const prev = new Date(inYear[i - 1] + 'T00:00:00');
    prev.setDate(prev.getDate() + 1);
    if (dayKey(prev) === inYear[i]) {
      run++;
    } else {
      run = 1;
      runStart = inYear[i];
    }
    if (run > best.length) best = { length: run, from: runStart, to: inYear[i] };
  }
  return best;
}

// ── Tiers & badges ────────────────────────────────────────────────────────
function tierFor(done, goal) {
  const frac = goal > 0 ? done / goal : 0;
  let picked = TIERS[0];
  TIERS.forEach(t => { if (frac >= t.at) picked = t; });
  return picked;
}

function streakHeat(n) {
  let picked = null;
  STREAK_HEAT.forEach(h => { if (n >= h.at) picked = h; });
  return picked;
}

function buildBadges(st) {
  const defs = [
    { id: 'first', name: 'First light', icon: 'book', have: st.yearCount, need: 1, hint: 'Finish a book this year' },
    { id: 'ten', name: 'Double digits', icon: 'bars', have: st.yearCount, need: 10, hint: '10 books in one year' },
    { id: 'goal', name: 'Goal met', icon: 'target', have: st.yearCount, need: st.goal, hint: 'Reach the yearly goal' },
    { id: 'week', name: 'Seven straight', icon: 'flame', have: st.bestStreak, need: 7, hint: 'A 7-day reading streak' },
    { id: 'fortnight', name: 'Fortnight', icon: 'flame', have: st.bestStreak, need: 14, hint: 'A 14-day reading streak' },
    { id: 'month', name: 'Long haul', icon: 'flame', have: st.bestStreak, need: 30, hint: 'A 30-day reading streak' },
    { id: 'seasons', name: 'Four seasons', icon: 'seasons', have: st.quarters, need: 4, hint: 'Finish a book in all four quarters' },
    { id: 'century', name: 'Century shelf', icon: 'shelf', have: st.totalRead, need: 100, hint: '100 books read, all time' }
  ];
  return defs.map(d => {
    const need = Math.max(1, d.need);
    const have = Math.max(0, d.have || 0);
    const earned = have >= need;
    return {
      ...d,
      earned,
      pct: Math.min(100, Math.round(have / need * 100)) + '%',
      progressLabel: earned ? 'Earned' : have + ' of ' + need
    };
  });
}

// ── Series grouping & odd-year outlier detection ──────────────────────────
function metaForBook(meta, b) {
  const e = meta && meta[b.id];
  return e && e.t === b.title ? e : null;
}

function seriesInfoFor(b, meta) {
  const e = metaForBook(meta, b);
  let name = '', no = null;
  if (b.series || b.seriesSet) {
    name = seriesBase(b.series);
    no = seriesNum(b.series);
    if (name && no == null && e && e.s && seriesKey(e.s) === seriesKey(name)) no = e.n;
  } else if (e && e.s) {
    name = e.s;
    no = e.n;
  }
  const year = b.yearSet ? (b.year || null) : (b.year || (e && e.y) || null);
  return { name, no: no == null ? null : no, year };
}

function seriesTextFor(b, meta) {
  if (b.series) return b.series;
  const si = seriesInfoFor(b, meta);
  return seriesLabel(si.name, si.no);
}

function flagOddYears(items) {
  items.forEach(it => { it.yearOk = true; });
  const seq = items.filter(it => it.year && it.no != null && !it.b.yearSet);
  if (seq.length < 3) return;
  const len = [];
  const prev = [];
  seq.forEach((it, i) => {
    len[i] = 1;
    prev[i] = -1;
    for (let j = 0; j < i; j++) {
      if (seq[j].year <= it.year && len[j] + 1 > len[i]) {
        len[i] = len[j] + 1;
        prev[i] = j;
      }
    }
  });
  const keep = new Set();
  for (let i = len.indexOf(Math.max(...len)); i >= 0; i = prev[i]) keep.add(seq[i]);
  seq.forEach(it => { if (!keep.has(it)) it.yearOk = false; });
}

function buildSeries(books, meta) {
  const groups = new Map();
  (books || []).forEach(b => {
    const si = seriesInfoFor(b, meta);
    const key = seriesKey(si.name);
    if (!key) return;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, spellings: {}, items: [] });
    g.spellings[si.name] = (g.spellings[si.name] || 0) + 1;
    g.items.push({ b, no: si.no, year: si.year });
  });
  const out = [];
  groups.forEach(g => {
    if (g.items.length < 2) return;
    g.name = Object.keys(g.spellings).sort((x, y) => g.spellings[y] - g.spellings[x])[0];
    g.items.sort((x, y) => (x.no == null ? 1e9 : x.no) - (y.no == null ? 1e9 : y.no)
      || (x.year || 9999) - (y.year || 9999)
      || x.b.title.localeCompare(y.b.title));
    flagOddYears(g.items);
    g.total = g.items.length;
    g.read = g.items.filter(it => it.b.shelf === 'read').length;
    g.reading = g.items.filter(it => it.b.shelf === 'currently-reading').length;
    g.bucket = g.read === g.total ? 2 : (g.read || g.reading ? 0 : 1);
    out.push(g);
  });
  return out.sort((x, y) => x.bucket - y.bucket || x.name.localeCompare(y.name));
}

// ── Snapshot serialization & monotonic ID generation ──────────────────────
let _lastBookId = 0;

function nextBookId(existingBooks) {
  let max = Math.max(Date.now(), _lastBookId + 1);
  if (Array.isArray(existingBooks)) {
    for (const b of existingBooks) {
      if (b && typeof b.id === 'number' && b.id >= max) max = b.id + 1;
    }
  }
  _lastBookId = max;
  return max;
}

function buildSnapshot(state) {
  const { books, progress, goal, shelf, lastProgressId, readDays } = state;
  const slim = (books || []).map(b => ({
    id: b.id,
    myRating: b.myRating,
    shelf: b.shelf,
    dateRead: b.dateRead,
    note: b.note,
    series: b.seriesSet ? b.series : undefined,
    seriesSet: b.seriesSet || undefined,
    year: b.yearSet ? (b.year || null) : undefined,
    yearSet: b.yearSet || undefined,
    _new: b._new ? b : undefined
  }));
  return {
    v: 1,
    slim,
    progress,
    goal,
    shelf,
    lastProgressId,
    readDays: readDays || [],
    updatedAt: Date.now()
  };
}

function mergeSnapshot(catalog, d) {
  const byId = {};
  (d.slim || []).forEach(x => { byId[x.id] = x; });
  const extras = (d.slim || []).filter(x => x._new).map(x => x._new);
  const merged = catalog.map(b => byId[b.id]
    ? {
      ...b,
      myRating: byId[b.id].myRating,
      shelf: byId[b.id].shelf,
      dateRead: byId[b.id].dateRead,
      note: byId[b.id].note || '',
      ...(byId[b.id].seriesSet ? { series: String(byId[b.id].series || ''), seriesSet: true } : {}),
      ...(byId[b.id].yearSet ? { year: +byId[b.id].year || null, yearSet: true } : {})
    }
    : b);
  return {
    books: [...extras, ...merged],
    progress: d.progress || {},
    goal: d.goal || 60,
    shelf: d.shelf || 'read',
    lastProgressId: d.lastProgressId == null ? null : d.lastProgressId,
    readDays: Array.isArray(d.readDays) ? d.readDays : []
  };
}
