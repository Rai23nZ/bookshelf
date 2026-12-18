// Cloud sync client, revision tracking (cloudRev), and /meta/* proxy helper.
// Coordinates with window.bookshelfSync (src/support.js) when present, and
// keeps cloudRev in its own localStorage key so it never pollutes snapshot().

class SyncService {
  constructor() {
    this.code = '';
    this.lastSync = null;
    this.cloudRev = null;
  }

  get url() {
    return (window.bookshelfSync && window.bookshelfSync.url) || SYNC_URL_FALLBACK;
  }

  get defaultUrl() {
    return (window.bookshelfSync && window.bookshelfSync.defaultUrl) || SYNC_URL_FALLBACK;
  }

  set url(value) {
    if (window.bookshelfSync) window.bookshelfSync.url = value;
  }

  isValidCode(code) {
    const c = String(code || '').trim();
    return c.length >= 16 && c.length <= 200 && /^[A-Za-z0-9_-]+$/.test(c);
  }

  load() {
    try { this.code = localStorage.getItem(SYNC_CODE_KEY) || ''; } catch (e) { this.code = ''; }
    try {
      const raw = localStorage.getItem(LAST_SYNC_KEY);
      const d = raw && JSON.parse(raw);
      this.lastSync = d && typeof d.at === 'number' ? d : null;
    } catch (e) { this.lastSync = null; }
    try {
      const rawRev = localStorage.getItem(CLOUD_REV_KEY);
      const rev = rawRev ? Number(rawRev) : NaN;
      this.cloudRev = Number.isFinite(rev) && rev > 0 ? rev : null;
    } catch (e) { this.cloudRev = null; }
    return { code: this.code, lastSync: this.lastSync, cloudRev: this.cloudRev, syncUrl: this.url };
  }

  setCode(code) {
    const v = String(code || '').trim();
    this.code = v;
    try {
      if (v) localStorage.setItem(SYNC_CODE_KEY, v);
      else localStorage.removeItem(SYNC_CODE_KEY);
    } catch (e) { /* blocked */ }
    // Changing code switches shelf identity; reset base revision so the user
    // isn't locked out by another shelf's timestamp.
    this.setCloudRev(null);
    return v;
  }

  setCloudRev(rev) {
    const n = rev == null ? null : Number(rev);
    this.cloudRev = (n !== null && Number.isFinite(n) && n > 0) ? n : null;
    try {
      if (this.cloudRev !== null) localStorage.setItem(CLOUD_REV_KEY, String(this.cloudRev));
      else localStorage.removeItem(CLOUD_REV_KEY);
    } catch (e) { /* blocked */ }
  }

  noteSync(kind, updatedAt) {
    if (updatedAt != null) this.setCloudRev(updatedAt);
    const entry = { at: Date.now(), kind };
    this.lastSync = entry;
    try { localStorage.setItem(LAST_SYNC_KEY, JSON.stringify(entry)); } catch (e) { /* blocked */ }
    return { lastSync: entry, syncStatus: this.label(entry) };
  }

  label(entry) {
    if (!entry) return '';
    const verb = entry.kind === 'download' ? 'Downloaded' : 'Uploaded';
    const d = new Date(entry.at);
    const time = d.toLocaleTimeString();
    if (dayKey(d) === todayKey()) return verb + ' ' + time + '.';
    return verb + ' ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ', ' + time + '.';
  }

  async push(snapshot, code, opts) {
    const o = opts || {};
    const c = String(code || this.code || '').trim();
    const baseUpdatedAt = o.force ? null : (o.baseUpdatedAt !== undefined ? o.baseUpdatedAt : this.cloudRev);
    const outbox = window.bookshelfSync;

    if (outbox && typeof outbox.push === 'function') {
      const res = await outbox.push(snapshot, c, { baseUpdatedAt, force: !!o.force });
      if (res && res.sent && res.updatedAt != null) this.setCloudRev(res.updatedAt);
      return res;
    }

    // Fallback when support layer failed to load.
    const headers = { 'content-type': 'application/json', 'x-sync-code': c };
    if (o.force) headers['x-force-overwrite'] = '1';
    else if (baseUpdatedAt != null) headers['x-base-updated-at'] = String(baseUpdatedAt);
    try {
      const r = await fetch(this.url, { method: 'PUT', headers, body: JSON.stringify(snapshot) });
      if (r.status === 409) {
        const body = await r.json().catch(() => ({}));
        return {
          sent: false,
          conflict: true,
          serverUpdatedAt: body.serverUpdatedAt || null,
          serverBooks: body.serverBooks || 0
        };
      }
      if (!r.ok) return { sent: false, error: 'server said ' + r.status };
      const body = await r.json().catch(() => ({}));
      if (body.updatedAt != null) this.setCloudRev(body.updatedAt);
      return { sent: true, updatedAt: body.updatedAt || null };
    } catch (err) {
      return { sent: false, error: err.message || 'network error' };
    }
  }

  async pull(code) {
    const c = String(code || this.code || '').trim();
    const r = await fetch(this.url, { method: 'GET', headers: { 'x-sync-code': c } });
    if (r.status === 404) throw new Error('nothing stored under this code yet');
    if (!r.ok) throw new Error('server said ' + r.status);
    const headerRev = r.headers.get('x-cloud-updated-at');
    const data = await r.json();
    const updatedAt = headerRev ? Number(headerRev) : (data && typeof data.updatedAt === 'number' ? data.updatedAt : null);
    return { data, updatedAt };
  }

  metaFetch(path, params, signal) {
    const code = String(this.code || '').trim();
    if (!this.isValidCode(code)) return Promise.resolve(null);
    const qs = Object.keys(params)
      .filter(k => params[k] != null && params[k] !== '')
      .map(k => k + '=' + encodeURIComponent(params[k]))
      .join('&');
    return fetch(this.url.replace(/\/+$/, '') + path + '?' + qs, {
      headers: { 'x-sync-code': code },
      signal
    }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  }

  proxiedCover(url) {
    if (!url || !/^https:\/\//i.test(url)) return url;
    return this.url.replace(/\/+$/, '') + '/meta/img?u=' + encodeURIComponent(url);
  }
}
