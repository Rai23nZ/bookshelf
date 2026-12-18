// Pure Goodreads-compatible CSV parsing, matching, and export formatting.
// Depends only on SHELVES (config.js) and seriesFromTitle/todayKey/nextBookId (domain.js).

function csvCols() {
  return {
    title: ['Title'],
    author: ['Author', 'Author l-f'],
    isbn13: ['ISBN13', 'ISBN-13'],
    isbn: ['ISBN'],
    isbn10: ['ISBN10', 'ISBN-10'],
    asin: ['ASIN'],
    rating: ['My Rating', 'Rating'],
    avgRating: ['Average Rating'],
    pages: ['Number of Pages', 'Pages'],
    dateRead: ['Date Read'],
    dateAdded: ['Date Added'],
    shelf: ['Exclusive Shelf', 'Shelves', 'Shelf', 'Status'],
    series: ['Series'],
    note: ['My Review', 'Private Notes', 'Review', 'Notes']
  };
}

function parseCsv(text) {
  const s = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const firstLine = s.split(/\r?\n/, 1)[0] || '';
  const commas = (firstLine.match(/,/g) || []).length;
  const semis = (firstLine.match(/;/g) || []).length;
  const delim = semis > commas ? ';' : ',';
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim());
  return rows.slice(1).filter(r => r.some(c => c.trim() !== '')).map(r => {
    const o = {};
    header.forEach((h, i) => { o[h] = (r[i] || '').trim(); });
    return o;
  });
}

function cleanIsbn(v) {
  return String(v || '').replace(/^="?/, '').replace(/"+$/, '').replace(/[^0-9Xx]/g, '');
}

function normDate(v) {
  const m = String(v || '').trim().match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  return m ? m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0') : '';
}

function normText(v) {
  return String(v || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function pickCol(row, keys) {
  for (const k of keys) { if (row[k]) return row[k]; }
  return '';
}

function pickIsbns(row, cols) {
  const candidates = [
    cleanIsbn(pickCol(row, cols.isbn13)),
    cleanIsbn(pickCol(row, cols.isbn)),
    cleanIsbn(pickCol(row, cols.isbn10))
  ].filter(Boolean);
  const isbn13 = candidates.find(v => v.replace(/[^0-9]/g, '').length === 13) || '';
  const isbn = candidates.find(v => v.length === 10) || '';
  return { isbn13, isbn };
}

function buildCsvSlim(catalog, text, extraPool) {
  const rows = parseCsv(text);
  if (!rows.length) return { error: 'That file has no rows to import' };
  const cols = csvCols();
  const shelfIds = SHELVES.map(sh => sh.id);
  const byIsbn13 = {};
  const byIsbn = {};
  const byTitleAuthor = {};
  const index = b => {
    if (b.isbn13) byIsbn13[b.isbn13] = b;
    if (b.isbn) byIsbn[b.isbn] = b;
    const key = normText(b.title) + '|' + normText(b.author);
    if (key !== '|') byTitleAuthor[key] = b;
  };
  catalog.forEach(index);
  (extraPool || []).forEach(index);

  const slim = [];
  const allExisting = [...catalog, ...(extraPool || [])];
  const createdIds = [];
  let matched = 0, added = 0, skipped = 0;

  rows.forEach(row => {
    const title = pickCol(row, cols.title).trim();
    if (!title) { skipped++; return; }
    const author = pickCol(row, cols.author).trim() || 'Unknown';
    const { isbn13, isbn } = pickIsbns(row, cols);
    const ratingRaw = parseFloat(pickCol(row, cols.rating));
    const myRating = Number.isFinite(ratingRaw) ? Math.min(5, Math.max(0, ratingRaw)) : 0;
    const dateRead = normDate(pickCol(row, cols.dateRead));
    const dateAdded = normDate(pickCol(row, cols.dateAdded)) || todayKey();
    const note = pickCol(row, cols.note);
    let shelf = pickCol(row, cols.shelf).trim().toLowerCase();
    if (!shelfIds.includes(shelf)) shelf = (dateRead || myRating) ? 'read' : 'to-read';

    const found = (isbn13 && byIsbn13[isbn13]) || (isbn && byIsbn[isbn])
      || byTitleAuthor[normText(title) + '|' + normText(author)];

    if (found) {
      matched++;
      slim.push({ id: found.id, myRating, shelf, dateRead, note });
    } else {
      added++;
      const pagesRaw = parseInt(pickCol(row, cols.pages), 10);
      const avgRaw = parseFloat(pickCol(row, cols.avgRating));
      const id = nextBookId(allExisting.concat(createdIds.map(cid => ({ id: cid }))));
      createdIds.push(id);
      const nb = {
        id,
        title,
        author,
        series: pickCol(row, cols.series).trim() || seriesFromTitle(title),
        isbn,
        isbn13,
        asin: pickCol(row, cols.asin),
        myRating,
        avgRating: Number.isFinite(avgRaw) ? avgRaw : null,
        pages: Number.isFinite(pagesRaw) ? pagesRaw : null,
        dateRead,
        dateAdded,
        shelf,
        readCount: shelf === 'read' ? 1 : 0,
        note,
        _new: true
      };
      slim.push({ id: nb.id, myRating, shelf, dateRead, note, _new: nb });
    }
  });

  if (!slim.length) return { error: 'No usable rows in that file — need at least a title in each' };
  return { slim, matched, added, skipped };
}

function csvResultMsg(r, tail) {
  return 'Imported ' + (r.matched + r.added) + ' books — ' + r.matched + ' matched, ' + r.added + ' new'
    + (r.skipped ? ', ' + r.skipped + ' skipped' : '') + tail;
}

function formatExportCsv(books, seriesTextFn) {
  const H = ['Title', 'Author', 'ISBN', 'ISBN13', 'ASIN', 'My Rating', 'Average Rating', 'Number of Pages', 'Date Read', 'Date Added', 'Shelves', 'Bookshelves', 'Series', 'My Review'];
  const q = v => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const rows = (books || []).map(b => [
    b.title, b.author,
    b.isbn ? '="' + b.isbn + '"' : '',
    b.isbn13 ? '="' + b.isbn13 + '"' : '',
    b.asin || '',
    b.myRating ? Math.round(b.myRating) : '',
    b.avgRating || '',
    b.pages || '',
    b.dateRead || '',
    b.dateAdded || '',
    b.shelf,
    '',
    seriesTextFn(b),
    b.note || ''
  ].map(q).join(','));
  return '\ufeff' + [H.join(','), ...rows].join('\r\n');
}
