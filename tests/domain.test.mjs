import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDomainContext() {
  const ctx = vm.createContext({ Date, Math, Set, Map, Array, Object, String, Number, RegExp, JSON, parseFloat, parseInt, isFinite, AbortController, AbortSignal, setTimeout, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(root, 'src/js/config.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/js/domain.js'), 'utf8'), ctx);
  return ctx;
}

test('dayKey formats local calendar date without UTC shift', () => {
  const ctx = loadDomainContext();
  const d = new Date(2026, 0, 5, 0, 30, 0);
  assert.equal(ctx.dayKey(d), '2026-01-05');
});

test('readingStreak handles active today, alive yesterday, and broken streak', () => {
  const ctx = loadDomainContext();
  assert.equal(ctx.readingStreak(['2026-12-16', '2026-12-17', '2026-12-18'], '2026-12-18'), 3);
  assert.equal(ctx.readingStreak(['2026-12-16', '2026-12-17'], '2026-12-18'), 2);
  assert.equal(ctx.readingStreak(['2026-12-15', '2026-12-16'], '2026-12-18'), 0);
});

test('longestStreakInYear clips cross-year runs and deduplicates days', () => {
  const ctx = loadDomainContext();
  const res = ctx.longestStreakInYear([
    '2025-12-30', '2025-12-31', '2026-01-01', '2026-01-02', '2026-01-02',
    '2026-05-03', '2026-05-04', '2026-05-05', '2026-05-06'
  ], '2026');
  assert.equal(res.length, 4);
  assert.equal(res.from, '2026-05-03');
  assert.equal(res.to, '2026-05-06');
});

test('buildSeries orders by number then year and flags odd years', () => {
  const ctx = loadDomainContext();
  const books = [
    { id: 1, title: 'Book One', author: 'A', series: 'Test #1', year: 2000, shelf: 'read' },
    { id: 2, title: 'Book Two', author: 'A', series: 'The Test #2', year: 2002, shelf: 'read' },
    { id: 3, title: 'Book Three', author: 'A', series: 'Test series #3', year: 1984, shelf: 'to-read' },
    { id: 4, title: 'Book Four', author: 'A', series: 'Test #4', year: 2005, shelf: 'to-read' },
    { id: 5, title: 'Standalone', author: 'B', series: '', year: 2020, shelf: 'read' }
  ];
  const groups = ctx.buildSeries(books, {});
  assert.equal(groups.length, 1);
  assert.equal(groups[0].items.length, 4);
  assert.deepEqual([...groups[0].items.map(it => it.no)], [1, 2, 3, 4]);
  assert.equal(groups[0].items[2].yearOk, false);
  assert.equal(groups[0].items[0].yearOk, true);
  assert.equal(groups[0].items[3].yearOk, true);
});

test('nextBookId stays monotonic and avoids collisions with existing books', () => {
  const ctx = loadDomainContext();
  const now = Date.now();
  const id1 = ctx.nextBookId([{ id: now + 50 }]);
  const id2 = ctx.nextBookId([{ id: id1 }]);
  assert.ok(id1 > now + 50);
  assert.ok(id2 > id1);
});

test('buildSnapshot and mergeSnapshot preserve _new extras, seriesSet, yearSet, and readDays', () => {
  const ctx = loadDomainContext();
  const catalog = [{ id: 0, title: 'Base', author: 'Auth', series: 'S #1', myRating: 0, shelf: 'to-read', dateRead: '', note: '' }];
  const extra = { id: 99999, title: 'Extra', author: 'Me', series: 'E #1', myRating: 4.5, shelf: 'read', dateRead: '2026-12-18', note: 'Great', _new: true };
  const snap = ctx.buildSnapshot({
    books: [extra, { ...catalog[0], myRating: 3.5, shelf: 'read', dateRead: '2026-12-10', note: 'Ok', series: 'Override #2', seriesSet: true, year: 2011, yearSet: true }],
    progress: { 0: 50 },
    goal: 45,
    shelf: 'read',
    lastProgressId: 0,
    readDays: ['2026-12-18']
  });
  const merged = ctx.mergeSnapshot(catalog, snap);
  assert.equal(merged.books.length, 2);
  assert.equal(merged.books[0].title, 'Extra');
  assert.equal(merged.books[1].series, 'Override #2');
  assert.equal(merged.books[1].year, 2011);
  assert.equal(merged.goal, 45);
  assert.deepEqual([...merged.readDays], ['2026-12-18']);
});
