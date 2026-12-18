// Shared constants for the Bookshelf app.
// DEFAULT_SYNC_URL is also injected into src/support.js by build/build.py so
// both layers always agree on the fallback endpoint.
const SYNC_URL_FALLBACK = 'https://bookshelf-sync.cloudflare-uncommon.workers.dev';

// Replaced by build/build.py with an 8-char SHA-256 hash of all src/ files.
const BUILD_ID = '__BUILD_ID__';

// Root tab that back navigation unwinds to before letting the app close.
const ROOT_SCREEN = 'library';

// Bump to invalidate previously cached Goodreads cover URLs — see migrateCovers().
// 4: drops only colliding covers (two books sharing one image URL).
const COVER_EPOCH = 4;

const STORE_KEY = 'bookshelf.v1';
const COVER_KEY = 'bookshelf.covers.v1';
const STAGE_KEY = 'bookshelf.stage.v1';
const COVER_EPOCH_KEY = 'bookshelf.coverepoch.v1';
const META_KEY = 'bookshelf.meta.v1';
const SYNC_CODE_KEY = 'bookshelf.synccode.v1';
const LAST_SYNC_KEY = 'bookshelf.lastsync.v1';
const CLOUD_REV_KEY = 'bookshelf.cloudrev.v1';

const RAIL_PREVIEW = 14;
const VISIBLE_CAP = 80;
const AUTO_SYNC_DEBOUNCE_MS = 1500;
const SAVE_DEBOUNCE_MS = 400;

const PH = [
  'linear-gradient(150deg,#b8632d,#7a3c19)',
  'linear-gradient(150deg,#7c8e60,#4d5938)',
  'linear-gradient(150deg,#8d8271,#514b3f)',
  'linear-gradient(150deg,#c58352,#8f4719)',
  'linear-gradient(150deg,#647348,#384227)',
  'linear-gradient(150deg,#443f39,#221f1c)'
];

const SHELVES = [
  { id: 'read', label: 'Read' },
  { id: 'currently-reading', label: 'Reading' },
  { id: 'to-read', label: 'Want to read' }
];

const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];

const SOURCE_LABELS = {
  goodreads: 'Goodreads',
  google: 'Google Books',
  openlibrary: 'Open Library'
};

const ICONS = {
  shelf: 'M4 5h5v14H4zM11 5h4v14h-4zM17.5 5.6l3.4 1-3.7 13.3-3.4-1z',
  reading: 'M4 5.5c3 0 6 .6 8 2 2-1.4 5-2 8-2v12c-3 0-6 .6-8 2-2-1.4-5-2-8-2z',
  lists: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  stats: 'M5 19V11M12 19V5M19 19v-6',
  export: 'M12 4v11M7 12l5 5 5-5M5 20h14'
};

const TIERS = [
  { id: 'unopened', name: 'Unopened', at: 0,
    fill: 'linear-gradient(150deg,#4a4540,#2b2724)', core: '#2b2724', ring: '#7e7569', ink: '#d6cfc6', glow: 'none' },
  { id: 'reader', name: 'Reader', at: 0.01,
    fill: 'linear-gradient(150deg,#7d8c63,#4e5a38)', core: '#414b2f', ring: '#b4c694', ink: '#f4f7ee', glow: 'none' },
  { id: 'devoted', name: 'Devoted', at: 0.25,
    fill: 'linear-gradient(150deg,#8d7a3d,#5a5829)', core: '#4c4b23', ring: '#d7c272', ink: '#fcf8ea', glow: 'none' },
  { id: 'bibliophile', name: 'Bibliophile', at: 0.5,
    fill: 'linear-gradient(150deg,#be7233,#854618)', core: '#6f3a13', ring: '#efb072', ink: '#fff6ee', glow: '0 4px 16px rgba(208,133,67,.30)' },
  { id: 'luminary', name: 'Luminary', at: 0.75,
    fill: 'linear-gradient(150deg,#d8963c,#9e5316)', core: '#824412', ring: '#f7c676', ink: '#fff8ef', glow: '0 5px 20px rgba(224,162,75,.38)' },
  { id: 'laureate', name: 'Laureate', at: 1,
    fill: 'linear-gradient(150deg,#f2c866,#c4741d)', core: '#7d460e', ring: '#ffe49e', ink: '#2b2010', glow: '0 6px 24px rgba(242,200,102,.45)' }
];

const STREAK_HEAT = [
  { at: 2, bg: '#93a875', ink: '#212718' },
  { at: 7, bg: '#d4a64c', ink: '#261e0c' },
  { at: 14, bg: '#e58844', ink: '#2b1a0c' },
  { at: 30, bg: '#ec6b45', ink: '#28100a' },
  { at: 100, bg: '#f7d074', ink: '#3b2104' }
];

const BADGE_ICONS = {
  book: ['M4 5.5c3 0 6 .6 8 2 2-1.4 5-2 8-2v12c-3 0-6 .6-8 2-2-1.4-5-2-8-2z'],
  bars: ['M5 19V11M12 19V5M19 19v-6'],
  target: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z', 'M12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z'],
  flame: ['M12 3c.6 3-1.2 4.2-2.4 5.7A6.4 6.4 0 0 0 8 12.6a4 4 0 0 0 8 0c0-1.3-.5-2.2-1-3 2 1.2 3 3 3 5a6 6 0 0 1-12 0c0-4 3.4-6.6 6-11.6z'],
  shelf: ['M4 5h5v14H4zM11 5h4v14h-4zM17.5 5.6l3.4 1-3.7 13.3-3.4-1z'],
  seasons: ['M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17z', 'M12 3.5v17M3.5 12h17']
};
