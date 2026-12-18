import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../cloudflare-worker/sync-worker.js';

function createMockKV() {
  const store = new Map();
  return {
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    }
  };
}

const ORIGIN = 'https://bookshelf.cloudflare-uncommon.workers.dev';
const CODE = 'abcdef0123456789abcdef0123456789';

test('OPTIONS preflight exposes conflict headers', async () => {
  const req = new Request('https://sync.example/', {
    method: 'OPTIONS',
    headers: { origin: ORIGIN }
  });
  const res = await worker.fetch(req, { BOOKSHELF_KV: createMockKV() });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  const allow = res.headers.get('access-control-allow-headers') || '';
  assert.match(allow, /x-base-updated-at/);
  assert.match(allow, /x-force-overwrite/);
  assert.match(res.headers.get('access-control-expose-headers') || '', /x-cloud-updated-at/);
});

test('PUT/GET round-trip enforces x-base-updated-at and returns 409 on stale revision', async () => {
  const env = { BOOKSHELF_KV: createMockKV() };

  // Initial upload
  const put1 = await worker.fetch(new Request('https://sync.example/', {
    method: 'PUT',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-sync-code': CODE },
    body: JSON.stringify({ v: 1, slim: [{ id: 1 }] })
  }), env);
  assert.equal(put1.status, 200);
  const d1 = await put1.json();
  assert.equal(typeof d1.updatedAt, 'number');

  // GET returns x-cloud-updated-at
  const get1 = await worker.fetch(new Request('https://sync.example/', {
    method: 'GET',
    headers: { origin: ORIGIN, 'x-sync-code': CODE }
  }), env);
  assert.equal(get1.status, 200);
  assert.equal(get1.headers.get('x-cloud-updated-at'), String(d1.updatedAt));

  // Second upload with matching base revision succeeds and advances updatedAt
  const put2 = await worker.fetch(new Request('https://sync.example/', {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'x-sync-code': CODE,
      'x-base-updated-at': String(d1.updatedAt)
    },
    body: JSON.stringify({ v: 1, slim: [{ id: 1 }, { id: 2 }] })
  }), env);
  assert.equal(put2.status, 200);
  const d2 = await put2.json();
  assert.ok(d2.updatedAt > d1.updatedAt);

  // Stale base revision triggers 409 Conflict
  const putConflict = await worker.fetch(new Request('https://sync.example/', {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'x-sync-code': CODE,
      'x-base-updated-at': String(d1.updatedAt)
    },
    body: JSON.stringify({ v: 1, slim: [{ id: 99 }] })
  }), env);
  assert.equal(putConflict.status, 409);
  const cf = await putConflict.json();
  assert.equal(cf.error, 'conflict');
  assert.equal(cf.serverUpdatedAt, d2.updatedAt);
  assert.equal(cf.serverBooks, 2);

  // Force overwrite bypasses 409
  const putForce = await worker.fetch(new Request('https://sync.example/', {
    method: 'PUT',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
      'x-sync-code': CODE,
      'x-base-updated-at': String(d1.updatedAt),
      'x-force-overwrite': '1'
    },
    body: JSON.stringify({ v: 1, slim: [{ id: 99 }] })
  }), env);
  assert.equal(putForce.status, 200);
});

test('/meta/search rejects malformed sync code and /meta/img blocks disallowed host', async () => {
  const env = { BOOKSHELF_KV: createMockKV() };
  const badMeta = await worker.fetch(new Request('https://sync.example/meta/search?q=dune', {
    headers: { 'x-sync-code': 'short' }
  }), env);
  assert.equal(badMeta.status, 400);

  const badImg = await worker.fetch(new Request('https://sync.example/meta/img?u=' + encodeURIComponent('https://evil.example/a.png')), env);
  assert.equal(badImg.status, 403);
});

test('/meta/img enforces MAX_IMG on chunked streams without content-length', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        // 9 MB total in 3 MB chunks, no content-length header.
        for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(3 * 1024 * 1024));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  };
  try {
    const res = await worker.fetch(new Request('https://sync.example/meta/img?u=' + encodeURIComponent('https://covers.openlibrary.org/b/id/1-M.jpg')), { BOOKSHELF_KV: createMockKV() });
    assert.equal(res.status, 200);
    await assert.rejects(() => res.arrayBuffer(), /image too large/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
