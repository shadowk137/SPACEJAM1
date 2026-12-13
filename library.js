'use strict';
// The music library: a SQLite database (built into Node 22.13+) plus a folder of
// audio files. Songs stay here across restarts, as long as DATA_DIR is kept.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// node:sqlite still prints an "experimental" warning; keep the console clean.
const origEmit = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (String(w && w.message || w).includes('SQLite')) return;
  return origEmit.call(process, w, ...rest);
};
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const AUDIO_DIR = path.join(DATA_DIR, 'audio');
fs.mkdirSync(AUDIO_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'library.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS tracks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT NOT NULL,
    artist      TEXT NOT NULL DEFAULT '',
    album       TEXT NOT NULL DEFAULT '',
    license     TEXT NOT NULL DEFAULT '',
    source      TEXT NOT NULL DEFAULT 'upload',   -- 'upload' or 'archive.org'
    source_url  TEXT NOT NULL DEFAULT '',
    file        TEXT NOT NULL,
    mime        TEXT NOT NULL,
    size        INTEGER NOT NULL,
    sha256      TEXT NOT NULL UNIQUE,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    added_by    TEXT NOT NULL DEFAULT '',
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tracks_search ON tracks(title, artist);
`);

// What kind of audio a file holds, judged by its first bytes, never by its name.
function sniff(buf) {
  if (buf.length < 12) return null;
  const s4 = buf.toString('latin1', 0, 4);
  if (buf.toString('latin1', 0, 3) === 'ID3') return { mime: 'audio/mpeg', ext: '.mp3' };
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return { mime: 'audio/mpeg', ext: '.mp3' };
  if (buf.toString('latin1', 4, 8) === 'ftyp') return { mime: 'audio/mp4', ext: '.m4a' }; // .mp4 / .m4a
  if (s4 === 'OggS') return { mime: 'audio/ogg', ext: '.ogg' };
  if (s4 === 'fLaC') return { mime: 'audio/flac', ext: '.flac' };
  if (s4 === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') return { mime: 'audio/wav', ext: '.wav' };
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return { mime: 'audio/webm', ext: '.webm' };
  return null;
}

const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

function toTrack(row) {
  if (!row) return null;
  return {
    id: 'lib-' + row.id,
    src: 'lib',
    title: row.title,
    artist: row.artist,
    album: row.album,
    license: row.license,
    sourceUrl: row.source_url,
    duration: row.duration_ms,
    url: '/media/' + row.id,
  };
}

const q = {
  insert: db.prepare(`INSERT INTO tracks (title, artist, album, license, source, source_url, file, mime, size, sha256, duration_ms, added_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  bySha: db.prepare('SELECT * FROM tracks WHERE sha256 = ?'),
  bySourceUrl: db.prepare('SELECT id FROM tracks WHERE source_url = ? AND source_url != \'\''),
  byId: db.prepare('SELECT * FROM tracks WHERE id = ?'),
  count: db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM tracks'),
  recent: db.prepare('SELECT * FROM tracks ORDER BY id DESC LIMIT ?'),
  all: db.prepare('SELECT * FROM tracks ORDER BY id LIMIT ?'),
  search: db.prepare(`SELECT * FROM tracks WHERE title LIKE ? ESCAPE '\\' OR artist LIKE ? ESCAPE '\\' OR album LIKE ? ESCAPE '\\'
    ORDER BY id DESC LIMIT ?`),
};

/** Save audio into the library. Returns { track, duplicate }. Throws on bad input. */
function addAudio(buf, meta = {}) {
  const kind = sniff(buf);
  if (!kind) { const e = new Error('That file isn’t a supported audio file (MP3, MP4/M4A, OGG, WAV, FLAC or WebM).'); e.status = 415; throw e; }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const dup = q.bySha.get(sha);
  if (dup) return { track: toTrack(dup), duplicate: true };
  const file = sha.slice(0, 32) + kind.ext;
  fs.writeFileSync(path.join(AUDIO_DIR, file), buf);
  const r = q.insert.run(
    clean(meta.title, 200) || 'Untitled', clean(meta.artist, 100), clean(meta.album, 150), clean(meta.license, 200),
    meta.source === 'archive.org' ? 'archive.org' : 'upload', clean(meta.sourceUrl, 300),
    file, kind.mime, buf.length, sha,
    Math.max(0, Math.min(Math.round(Number(meta.duration) || 0), 12 * 3600 * 1000)),
    clean(meta.addedBy, 40), Date.now(),
  );
  return { track: toTrack(q.byId.get(Number(r.lastInsertRowid))), duplicate: false };
}

function search(text, limit = 30) {
  text = clean(text, 100);
  if (!text) return q.recent.all(limit).map(toTrack);
  const like = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  return q.search.all(like, like, like, limit).map(toTrack);
}

function get(libId) {
  const m = /^lib-(\d{1,9})$/.exec(String(libId || ''));
  return m ? toTrack(q.byId.get(Number(m[1]))) : null;
}
const fileFor = (n) => { const row = q.byId.get(Number(n)); return row ? { path: path.join(AUDIO_DIR, row.file), mime: row.mime, size: row.size } : null; };
const stats = () => { const r = q.count.get(); return { count: Number(r.n), bytes: Number(r.bytes) }; };
const all = (limit = 300) => q.all.all(limit).map(toTrack);
const hasSource = (url) => !!q.bySourceUrl.get(url);

module.exports = { addAudio, search, get, fileFor, stats, all, hasSource, sniff, DATA_DIR };
