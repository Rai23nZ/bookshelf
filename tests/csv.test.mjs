import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadCsvContext() {
  const ctx = vm.createContext({ Date, Math, Set, Map, Array, Object, String, Number, RegExp, JSON, parseFloat, parseInt, isFinite });
  vm.runInContext(fs.readFileSync(path.join(root, 'src/js/config.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/js/domain.js'), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'src/js/csv.js'), 'utf8'), ctx);
  return ctx;
}

test('parseCsv handles BOM, semicolons, quoted commas, and multiline notes', () => {
  const ctx = loadCsvContext();
  const text = '\ufeffTitle;Author;ISBN13;My Review\r\n"Война; и мир";Толстой;="9785171147426";"Line 1\nLine ""2"""\r\n';
  const rows = ctx.parseCsv(text);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Title, 'Война; и мир');
  assert.equal(ctx.cleanIsbn(rows[0].ISBN13), '9785171147426');
  assert.equal(rows[0]['My Review'], 'Line 1\nLine "2"');
});

test('buildCsvSlim matches Cyrillic titles and extracts Goodreads series suffix', () => {
  const ctx = loadCsvContext();
  const catalog = [
    { id: 0, title: 'Чай с психологом', author: 'Егор Егоров', isbn: '', isbn13: '', shelf: 'to-read' }
  ];
  const csv = [
    'Title,Author,ISBN13,Exclusive Shelf,My Rating,Date Read',
    'Чай с психологом,Егор Егоров,,read,4.2,2026/12/18',
    '"Memory Man (Amos Decker, #1)",David Baldacci,="9781455586387",to-read,0,'
  ].join('\n');
  const res = ctx.buildCsvSlim(catalog, csv, []);
  assert.equal(res.matched, 1);
  assert.equal(res.added, 1);
  assert.equal(res.slim[0].id, 0);
  assert.equal(res.slim[0].myRating, 4.2);
  assert.equal(res.slim[0].dateRead, '2026-12-18');
  assert.equal(res.slim[1]._new.series, 'Amos Decker #1');
  assert.equal(res.slim[1]._new.dateAdded, ctx.todayKey());
});

test('formatExportCsv round-trips through parseCsv', () => {
  const ctx = loadCsvContext();
  const books = [
    { id: 1, title: 'Dune, Messiah', author: 'Frank Herbert', isbn: '0441172695', isbn13: '9780441172696', myRating: 4.6, avgRating: 4.2, pages: 300, dateRead: '2026-11-01', dateAdded: '2026-10-01', shelf: 'read', series: 'Dune #2', note: 'Solid "sequel"' }
  ];
  const out = ctx.formatExportCsv(books, b => b.series);
  const rows = ctx.parseCsv(out);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Title, 'Dune, Messiah');
  assert.equal(rows[0]['My Rating'], '5');
  assert.equal(rows[0].Series, 'Dune #2');
  assert.equal(rows[0]['My Review'], 'Solid "sequel"');
});
