'use strict';
/**
 * SpaceJam server
 *  - serves the front end from ./public
 *  - /api/search   YouTube search (API key stays on the server)
 *  - /api/resolve  turn a pasted YouTube link into a track (no API key needed)
 *  - /ws           WebSocket rooms: shared queue + shared playback clock
 *
 * Audio and video are NOT proxied. Every listener's browser plays the video
 * through YouTube's own embedded player; this server only keeps them in sync.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch (_) { /* .env is optional */ }

const PORT = process.env.PORT === undefined ? 8888 : Number(process.env.PORT);
const HOST = process.env.HOST || (process.env.PORT ? '0.0.0.0' : '127.0.0.1');
const KEY = (process.env.YOUTUBE_API_KEY || '').trim();
const YT_BASE = process.env.YT_API_BASE || 'https://www.googleapis.com/youtube/v3';
const OEMBED_BASE = process.env.YT_OEMBED_BASE || 'https://www.youtube.com/oembed';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const library = require('./library');
const UPLOAD_MAX = (Number(process.env.UPLOAD_MAX_MB) || 30) * 1024 * 1024;
const LIBRARY_MAX = (Number(process.env.LIBRARY_MAX_MB) || 3000) * 1024 * 1024;

/* ───────────────────────── helpers ───────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(data);
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket.remoteAddress || 'unknown';
}

const hits = new Map();
function rateLimited(ip, bucket, max, windowMs) {
  const k = bucket + '|' + ip;
  const now = Date.now();
  let h = hits.get(k);
  if (!h || h.reset < now) { h = { count: 0, reset: now + windowMs }; hits.set(k, h); }
  h.count += 1;
  return h.count > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
}, 60000).unref();

function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(code); } catch (_) { return m; }
    }
    return Object.prototype.hasOwnProperty.call(named, e.toLowerCase()) ? named[e.toLowerCase()] : m;
  });
}

function parseIsoDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(iso || '');
  if (!m) return 0;
  const [d, h, mi, s] = m.slice(1).map((x) => Number(x) || 0);
  return (((d * 24 + h) * 60 + mi) * 60 + s) * 1000;
}

const thumbFor = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

/* ───────────────────────── YouTube ───────────────────────── */

async function ytFetch(endpoint, params) {
  const u = new URL(YT_BASE.replace(/\/$/, '') + '/' + endpoint);
  for (const [k, v] of Object.entries({ ...params, key: KEY })) u.searchParams.set(k, v);
  const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(body?.error?.message || 'YouTube API error');
    err.status = r.status;
    err.reason = body?.error?.errors?.[0]?.reason || '';
    throw err;
  }
  return body;
}

const REGION = (process.env.REGION || 'IN').toUpperCase().slice(0, 2); // country whose blocks we avoid

async function searchTracks(q) {
  const run = (extra) => ytFetch('search', {
    part: 'snippet', type: 'video', videoEmbeddable: 'true', videoSyndicated: 'true', regionCode: REGION, maxResults: '15', q, ...extra,
  });
  let data = await run({ videoCategoryId: '10' }); // 10 = Music
  if (!data.items || !data.items.length) data = await run({});
  const ids = (data.items || []).map((i) => i.id && i.id.videoId).filter(Boolean);
  if (!ids.length) return [];
  const det = await ytFetch('videos', { part: 'contentDetails,status', id: ids.join(',') });
  const byId = new Map((det.items || []).map((v) => [v.id, v]));
  const out = [];
  for (const item of data.items) {
    const id = item.id && item.id.videoId;
    const v = byId.get(id);
    if (!id || !v) continue;
    if (v.status && v.status.embeddable === false) continue;
    const rr = v.contentDetails && v.contentDetails.regionRestriction;
    if (rr && ((rr.blocked && rr.blocked.includes(REGION)) || (rr.allowed && !rr.allowed.includes(REGION)))) continue;
    out.push({
      topic: / - Topic$/.test(item.snippet.channelTitle || ''),
      id,
      title: decodeEntities(item.snippet.title).slice(0, 200),
      artist: decodeEntities(item.snippet.channelTitle || '').replace(/ - Topic$/, '').slice(0, 100),
      thumb: thumbFor(id),
      duration: parseIsoDuration(v.contentDetails && v.contentDetails.duration),
    });
  }
  // "Topic" channels are auto-generated audio uploads; labels rarely block embedding them
  out.sort((a, b) => Number(b.topic) - Number(a.topic));
  return out.slice(0, 10).map(({ topic, ...t }) => t);
}

async function playlistTracks(listId) {
  const items = [];
  let pageToken;
  for (let page = 0; page < 2; page++) { // up to 100 songs
    const d = await ytFetch('playlistItems', { part: 'snippet', playlistId: listId, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    items.push(...(d.items || []));
    pageToken = d.nextPageToken;
    if (!pageToken) break;
  }
  const ids = items.map((i) => i.snippet && i.snippet.resourceId && i.snippet.resourceId.videoId).filter((x) => /^[\w-]{11}$/.test(x || ''));
  const out = [];
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const det = await ytFetch('videos', { part: 'contentDetails,status,snippet', id: chunk.join(',') });
    const byId = new Map((det.items || []).map((v) => [v.id, v]));
    for (const id of chunk) {
      const v = byId.get(id);
      if (!v || (v.status && v.status.embeddable === false)) continue;
      const rr = v.contentDetails && v.contentDetails.regionRestriction;
      if (rr && ((rr.blocked && rr.blocked.includes(REGION)) || (rr.allowed && !rr.allowed.includes(REGION)))) continue;
      out.push({
        id,
        title: decodeEntities(v.snippet.title).slice(0, 200),
        artist: decodeEntities(v.snippet.channelTitle || '').replace(/ - Topic$/, '').slice(0, 100),
        thumb: thumbFor(id),
        duration: parseIsoDuration(v.contentDetails && v.contentDetails.duration),
      });
    }
  }
  return out;
}

const URL_RE = /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#\s]*&)?v=|embed\/|shorts\/|live\/))([\w-]{11})/;

async function resolveLink(input) {
  const m = URL_RE.exec(input);
  if (!m) { const e = new Error('That doesn’t look like a YouTube link.'); e.status = 400; throw e; }
  const id = m[1];
  const o = new URL(OEMBED_BASE);
  o.searchParams.set('url', 'https://www.youtube.com/watch?v=' + id);
  o.searchParams.set('format', 'json');
  const r = await fetch(o, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) {
    const e = new Error('That video doesn’t exist or can’t be played outside YouTube.');
    e.status = 404;
    throw e;
  }
  const info = await r.json();
  let duration = 0;
  if (KEY) {
    try {
      const det = await ytFetch('videos', { part: 'contentDetails,status', id });
      const v = det.items && det.items[0];
      if (v && v.status && v.status.embeddable === false) {
        const e = new Error('That video can’t be played outside YouTube.');
        e.status = 404;
        throw e;
      }
      duration = parseIsoDuration(v && v.contentDetails && v.contentDetails.duration);
    } catch (e) { if (e.status === 404) throw e; /* duration is optional */ }
  }
  return {
    id,
    title: decodeEntities(info.title || 'Untitled').slice(0, 200),
    artist: decodeEntities(info.author_name || '').replace(/ - Topic$/, '').slice(0, 100),
    thumb: thumbFor(id),
    duration,
  };
}

const searchCache = new Map();
const CACHE_TTL = 6 * 60 * 60 * 1000;
function cacheGet(k) {
  const hit = searchCache.get(k);
  if (hit && Date.now() - hit.t < CACHE_TTL) return hit.v;
  searchCache.delete(k);
  return null;
}
function cacheSet(k, v) {
  if (searchCache.size >= 500) searchCache.delete(searchCache.keys().next().value);
  searchCache.set(k, { t: Date.now(), v });
}

function youtubeErrorResponse(res, err) {
  if (err.reason === 'quotaExceeded' || err.reason === 'rateLimitExceeded' || err.reason === 'dailyLimitExceeded') {
    return sendJson(res, 429, { error: 'Today’s YouTube search limit is used up. Paste a YouTube link instead, or try again tomorrow.' });
  }
  if (err.reason === 'keyInvalid' || err.reason === 'forbidden' || err.reason === 'accessNotConfigured' || err.status === 403) {
    return sendJson(res, 502, { error: 'The server’s YouTube API key isn’t accepted. Check YOUTUBE_API_KEY and that YouTube Data API v3 is enabled.' });
  }
  if (err.status === 400 || err.status === 404) return sendJson(res, err.status, { error: err.message });
  console.error('YouTube error:', err.status || '', err.reason || '', err.message);
  return sendJson(res, 502, { error: 'YouTube search failed. Try again in a moment.' });
}

/* ───────────────────────── HTTP ───────────────────────── */

// Stream a library song. Supports Range requests so listeners can seek.
function serveMedia(req, res, n) {
  const f = library.fileFor(n);
  if (!f) { res.writeHead(404); return res.end(); }
  const base = { 'Content-Type': f.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0, end = f.size - 1, status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), f.size - 1); }
    else { start = Math.max(0, f.size - Number(m[2])); }
    if (start > end || start >= f.size) { res.writeHead(416, { 'Content-Range': `bytes */${f.size}` }); return res.end(); }
    status = 206; base['Content-Range'] = `bytes ${start}-${end}/${f.size}`;
  }
  res.writeHead(status, { ...base, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(f.path, { start, end }).on('error', () => res.destroy()).pipe(res);
}

// Read a request body, refusing anything bigger than max.
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const len = Number(req.headers['content-length'] || 0);
    if (len > max) { const e = new Error('too big'); e.status = 413; return reject(e); }
    const parts = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { const e = new Error('too big'); e.status = 413; req.destroy(); return reject(e); }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
const hdr = (req, k) => { try { return decodeURIComponent(String(req.headers[k] || '')); } catch (_) { return ''; } };

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  let file;
  try { file = path.join(PUBLIC_DIR, decodeURIComponent(rel)); } catch (_) { res.writeHead(400); return res.end(); }
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      // YouTube's embedded player needs to see where it is being embedded.
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const ip = clientIp(req);
  try {
    if (url.pathname === '/api/config') {
      const st = library.stats();
      return sendJson(res, 200, { search: !!KEY, library: st.count, uploadMaxMb: Math.round(UPLOAD_MAX / 1048576) });
    }
    const media = /^\/media\/(\d{1,9})$/.exec(url.pathname);
    if (media && (req.method === 'GET' || req.method === 'HEAD')) return serveMedia(req, res, media[1]);
    if (url.pathname === '/api/library') {
      if (rateLimited(ip, 'library', 60, 60000)) return sendJson(res, 429, { error: 'Slow down a little, then try again.' });
      return sendJson(res, 200, { results: library.search(url.searchParams.get('q') || '', 40), total: library.stats().count });
    }
    if (url.pathname === '/api/upload') {
      if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
      // Only people who are in a room right now can upload, so a public server isn't an open file host.
      const room = rooms.get(String(req.headers['x-room'] || '').toUpperCase());
      if (!room || !room.clients.size) return sendJson(res, 403, { error: 'Join a room first, then upload.' });
      if (rateLimited(ip, 'upload', 20, 60 * 60000)) return sendJson(res, 429, { error: 'That’s a lot of uploads. Try again in a while.' });
      if (library.stats().bytes > LIBRARY_MAX) return sendJson(res, 507, { error: 'The library is full on this server.' });
      let buf;
      try { buf = await readBody(req, UPLOAD_MAX); } catch (e) {
        return sendJson(res, e.status || 400, { error: e.status === 413 ? `Files can be up to ${Math.round(UPLOAD_MAX / 1048576)} MB.` : 'Upload failed.' });
      }
      try {
        const out = library.addAudio(buf, {
          title: hdr(req, 'x-title'), artist: hdr(req, 'x-artist'), duration: Number(req.headers['x-duration']) || 0,
          addedBy: hdr(req, 'x-name'), source: 'upload',
        });
        return sendJson(res, out.duplicate ? 200 : 201, out);
      } catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }
    }
    if (url.pathname === '/api/search') {
      if (!KEY) return sendJson(res, 503, { error: 'Search isn’t set up on this server. Paste a YouTube link instead.' });
      if (rateLimited(ip, 'search', 20, 60000)) return sendJson(res, 429, { error: 'Slow down a little, then search again.' });
      const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
      if (!q) return sendJson(res, 400, { error: 'Type something to search for.' });
      const ck = 's|' + q.toLowerCase();
      let results = cacheGet(ck);
      if (!results) { results = await searchTracks(q); cacheSet(ck, results); }
      return sendJson(res, 200, { results });
    }
    if (url.pathname === '/api/resolve') {
      if (rateLimited(ip, 'resolve', 30, 60000)) return sendJson(res, 429, { error: 'Slow down a little, then try again.' });
      const input = (url.searchParams.get('url') || '').trim().slice(0, 300);
      const ck = 'r|' + input;
      let track = cacheGet(ck);
      if (!track) { track = await resolveLink(input); cacheSet(ck, track); }
      return sendJson(res, 200, { results: [track] });
    }
    if (url.pathname === '/api/playlist') {
      if (rateLimited(ip, 'playlist', 6, 60000)) return sendJson(res, 429, { error: 'Slow down a little, then try again.' });
      const m = /[?&]list=([\w-]{10,60})/.exec(url.searchParams.get('url') || '');
      if (!m) return sendJson(res, 400, { error: 'That doesn’t look like a YouTube playlist link.' });
      const ck = 'p|' + m[1];
      let results = cacheGet(ck);
      if (!results) { results = await playlistTracks(m[1]); cacheSet(ck, results); }
      return sendJson(res, 200, { results });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res, url.pathname);
  } catch (err) {
    return youtubeErrorResponse(res, err);
  }
});

/* ───────────────────────── rooms ───────────────────────── */

const COLORS = ['#7c5cfc', '#00e5ff', '#ff6eb4', '#f7971e', '#43e97b', '#ff5f6d', '#a8edea', '#d94fc4'];
const MAX_QUEUE = 200;
const MAX_CLIENTS = 25;
const MAX_ROOMS = 200;
const ROOM_IDLE_MS = 30 * 60 * 1000;

const rooms = new Map();

function newRoom(code) {
  return {
    code,
    songs: new Map(), // every song ever added to the room, with play counts: the galaxy is drawn from this
    gv: 0, gvSent: 0,
    clients: new Set(),
    queue: [],
    index: -1,
    playing: false,
    ended: false,
    basePos: 0,        // ms into the current track at baseTime
    baseTime: Date.now(),
    playId: 0,         // increments each time a track is (re)started
    chat: [],
    colorCursor: 0,
    timer: null,
  };
}

const position = (r) => (r.playing ? r.basePos + (Date.now() - r.baseTime) : r.basePos);

function recordSong(r, t) {
  if (!r.songs.has(t.id)) {
    if (r.songs.size >= 300) return;
    r.songs.set(t.id, { id: t.id, src: t.src || 'yt', title: t.title, artist: t.artist, thumb: t.thumb || '', duration: t.duration, addedBy: t.addedBy, plays: 0 });
    r.gv += 1;
  }
}
const galaxyMsg = (r, extra) => JSON.stringify({ type: 'galaxy', songs: [...r.songs.values()], ...extra });
function startTrack(r, i) {
  const cur = r.queue[i];
  if (cur) { recordSong(r, cur); const g = r.songs.get(cur.id); if (g) { g.plays += 1; r.gv += 1; } }
  r.index = i; r.playing = true; r.ended = false;
  r.basePos = 0; r.baseTime = Date.now(); r.playId += 1;
}
function stopAtEnd(r) {
  r.playing = false; r.ended = true; r.basePos = 0; r.baseTime = Date.now();
}
function freeze(r) {
  r.basePos = position(r); r.baseTime = Date.now(); r.playing = false;
}

function snapshot(r) {
  return JSON.stringify({
    type: 'state', queue: r.queue, index: r.index, playing: r.playing, ended: r.ended,
    pos: Math.round(position(r)), ts: Date.now(), playId: r.playId,
  });
}
function broadcast(r, str, except) {
  for (const c of r.clients) if (c !== except && c.readyState === 1) c.send(str);
}
const pushState = (r) => {
  broadcast(r, snapshot(r));
  if (r.gv !== r.gvSent) { r.gvSent = r.gv; broadcast(r, galaxyMsg(r)); }
};
const membersOf = (r) => [...r.clients].map((c) => ({ id: c.meta.id, name: c.meta.name, color: c.meta.color }));
const pushMembers = (r) => broadcast(r, JSON.stringify({ type: 'members', members: membersOf(r) }));
const notice = (r, text, except) => broadcast(r, JSON.stringify({ type: 'chat', system: true, text, ts: Date.now() }), except);

function cleanTrack(t, by) {
  if (!t || typeof t !== 'object') return null;
  const id = String(t.id || '');
  if (id.startsWith('lib-')) {
    const lt = library.get(id);
    return lt ? { ...lt, addedBy: by } : null;
  }
  if (!/^[\w-]{11}$/.test(id)) return null;
  return {
    id,
    title: String(t.title || 'Untitled').slice(0, 200),
    artist: String(t.artist || '').slice(0, 100),
    thumb: thumbFor(id),
    duration: Math.max(0, Math.min(Number(t.duration) || 0, 12 * 3600 * 1000)),
    addedBy: by,
  };
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// A song failed to play (usually blocked from embedding). Try another upload of the
// same song (up to 3 times), and only skip it if none works.
function skipFailed(r, t) {
  broadcast(r, JSON.stringify({ type: 'chat', system: true, text: `Skipped “${t ? t.title : 'a song'}” because it can’t be played here`, ts: Date.now() }));
  if (r.index + 1 < r.queue.length) startTrack(r, r.index + 1); else stopAtEnd(r);
  pushState(r);
}
function recoverFromError(r) {
  const idx = r.index, t = r.queue[idx];
  if (!t) return;
  if (t.src === 'lib') { r.playId += 1; return skipFailed(r, t); }
  const tried = t.tried || [t.id];
  r.playId += 1; // ignore the other listeners' identical error reports
  const done = (alt) => {
    if (r.index !== idx || r.queue[idx] !== t) return pushState(r); // room moved on meanwhile
    if (!alt) return skipFailed(r, t);
    r.queue[idx] = { ...alt, addedBy: t.addedBy, tried: [...tried, alt.id] };
    recordSong(r, r.queue[idx]);
    broadcast(r, JSON.stringify({ type: 'chat', system: true, text: `“${t.title}” is blocked here, trying another version`, ts: Date.now() }));
    startTrack(r, idx);
    pushState(r);
  };
  if (tried.length >= 4 || !KEY) return done(null);
  searchTracks(`${t.title} ${t.artist} audio`)
    .then((list) => done(list.find((x) => !tried.includes(x.id)) || null))
    .catch(() => done(null));
}

function handleJoin(ws, m) {
  if (ws.meta) return;
  const code = String(m.room || '').toUpperCase();
  if (!/^[A-Z0-9-]{3,12}$/.test(code)) {
    send(ws, { type: 'error', message: 'Room codes use letters, numbers and dashes (3–12 characters).' });
    return ws.close();
  }
  let r = rooms.get(code);
  if (!r) {
    if (rooms.size >= MAX_ROOMS) {
      send(ws, { type: 'error', message: 'The server is busy. Try again in a bit.' });
      return ws.close();
    }
    r = newRoom(code);
    rooms.set(code, r);
  }
  if (r.clients.size >= MAX_CLIENTS) {
    send(ws, { type: 'error', message: 'That room is full.' });
    return ws.close();
  }
  clearTimeout(r.timer);
  const name = String(m.name || '').replace(/\s+/g, ' ').trim().slice(0, 20) || 'Guest';
  ws.meta = {
    id: crypto.randomBytes(4).toString('hex'),
    name,
    color: COLORS[r.colorCursor++ % COLORS.length],
    room: r,
  };
  r.clients.add(ws);
  send(ws, { type: 'welcome', you: { id: ws.meta.id, name, color: ws.meta.color }, members: membersOf(r), chat: r.chat, code });
  ws.send(snapshot(r));
  ws.send(galaxyMsg(r));
  pushMembers(r);
  notice(r, `${name} joined`, ws);
}

function handleMessage(ws, m) {
  const r = ws.meta.room;
  const name = ws.meta.name;
  switch (m.type) {
    case 'add': {
      const t = cleanTrack(m.track, name);
      if (!t) return;
      if (r.queue.length >= MAX_QUEUE) return send(ws, { type: 'error', message: 'The queue is full.', soft: true });
      r.queue.push(t);
      recordSong(r, t);
      if (r.index === -1 || r.ended || m.playNow === true) startTrack(r, r.queue.length - 1);
      return pushState(r);
    }
    case 'resetGalaxy': { // start the galaxy over: empty, from the queue, or from the whole library
      const mode = ['empty', 'queue', 'library'].includes(m.mode) ? m.mode : 'empty';
      r.songs = new Map();
      if (mode === 'queue') r.queue.forEach((t) => recordSong(r, t));
      if (mode === 'library') library.all(300).forEach((t) => recordSong(r, t));
      r.gv += 1; r.gvSent = r.gv;
      broadcast(r, galaxyMsg(r, { reset: { by: name, mode } }));
      const what = { empty: 'cleared the galaxy', queue: 'rebuilt the galaxy from the queue', library: 'filled the galaxy with the whole library' }[mode];
      return notice(r, `${name} ${what}`);
    }
    case 'addMany': { // a whole playlist at once
      if (!Array.isArray(m.tracks)) return;
      let added = 0;
      for (const raw of m.tracks.slice(0, 100)) {
        if (r.queue.length >= MAX_QUEUE) break;
        const t = cleanTrack(raw, name);
        if (!t) continue;
        r.queue.push(t); recordSong(r, t); added += 1;
      }
      if (!added) return;
      if (r.index === -1 || r.ended) startTrack(r, r.queue.length - added);
      notice(r, `${name} added ${added} songs from a playlist`);
      return pushState(r);
    }
    case 'play': {
      const i = Number(m.index);
      if (!Number.isInteger(i) || i < 0 || i >= r.queue.length) return;
      startTrack(r, i);
      return pushState(r);
    }
    case 'toggle': {
      if (r.index === -1) { if (r.queue.length) startTrack(r, 0); else return; }
      else if (r.playing) freeze(r);
      else if (r.ended) startTrack(r, r.index);
      else { r.playing = true; r.baseTime = Date.now(); }
      return pushState(r);
    }
    case 'seek': {
      if (r.index === -1) return;
      const cur = r.queue[r.index];
      let p = Math.max(0, Number(m.pos) || 0);
      if (cur && cur.duration) p = Math.min(p, Math.max(0, cur.duration - 500));
      r.basePos = p; r.baseTime = Date.now();
      return pushState(r);
    }
    case 'next': {
      if (r.index === -1) return;
      if (r.index + 1 < r.queue.length) startTrack(r, r.index + 1); else stopAtEnd(r);
      return pushState(r);
    }
    case 'prev': {
      if (r.index === -1) return;
      if (position(r) > 3000 || r.index === 0) { r.basePos = 0; r.baseTime = Date.now(); }
      else startTrack(r, r.index - 1);
      return pushState(r);
    }
    case 'remove': {
      const i = Number(m.index);
      if (!Number.isInteger(i) || i < 0 || i >= r.queue.length) return;
      const wasPlaying = r.playing;
      r.queue.splice(i, 1);
      if (!r.queue.length) { r.index = -1; r.playing = false; r.ended = false; r.basePos = 0; r.baseTime = Date.now(); r.playId += 1; }
      else if (i < r.index) r.index -= 1;
      else if (i === r.index) {
        if (i < r.queue.length) { startTrack(r, i); r.playing = wasPlaying; }
        else { r.index = r.queue.length - 1; stopAtEnd(r); r.playId += 1; }
      }
      return pushState(r);
    }
    case 'ended': {
      // Every listener reports when their player finishes; playId makes sure
      // the room only advances once per track.
      if (m.playId !== r.playId || r.index === -1) return;
      if (!m.error && !r.playing) return;
      if (m.error) return recoverFromError(r);
      if (r.index + 1 < r.queue.length) startTrack(r, r.index + 1); else stopAtEnd(r);
      return pushState(r);
    }
    case 'chat': {
      const text = String(m.text || '').trim().slice(0, 300);
      if (!text) return;
      const msg = { type: 'chat', name, color: ws.meta.color, text, ts: Date.now() };
      r.chat.push(msg);
      if (r.chat.length > 50) r.chat.shift();
      return broadcast(r, JSON.stringify(msg));
    }
    default:
  }
}

function handleClose(ws) {
  const meta = ws.meta;
  if (!meta) return;
  const r = meta.room;
  r.clients.delete(ws);
  if (r.clients.size) {
    pushMembers(r);
    notice(r, `${meta.name} left`);
  } else {
    freeze(r); // don't let the song clock run while nobody is listening
    clearTimeout(r.timer);
    r.timer = setTimeout(() => { if (!r.clients.size) rooms.delete(r.code); }, ROOM_IDLE_MS);
    r.timer.unref();
  }
}

/* ───────────────────────── WebSocket ───────────────────────── */

const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const origin = req.headers.origin;
  let originOk = true;
  if (origin) { try { originOk = new URL(origin).host === req.headers.host; } catch (_) { originOk = false; } }
  if (url.pathname !== '/ws' || !originOk) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.rl = { n: 0, t: Date.now() };
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.rl.t > 5000) ws.rl = { n: 0, t: now };
    ws.rl.n += 1;
    if (ws.rl.n > 200) return ws.terminate();
    if (ws.rl.n > 40) return;
    let m;
    try { m = JSON.parse(raw.toString()); } catch (_) { return; }
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ping') return send(ws, { type: 'pong', t0: m.t0, ts: Date.now() });
    if (m.type === 'join') return handleJoin(ws, m);
    if (!ws.meta) return;
    handleMessage(ws, m);
  });
  ws.on('close', () => handleClose(ws));
  ws.on('error', () => {});
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);
heartbeat.unref();

/* ───────────────────────── start ───────────────────────── */

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`SpaceJam is running at http://${shown}:${server.address().port}/`);
    if (!KEY) console.log('No YOUTUBE_API_KEY set: YouTube search is off, but the library and pasting YouTube links work.');
    const st = library.stats();
    console.log(`Library: ${st.count} songs in ${library.DATA_DIR}`);
    if (!st.count && process.env.SEED_ON_START !== '0') {
      console.log('The library is empty, so free-to-share songs are being added in the background (npm run seed does the same).');
      require('./scripts/seed').seed({ log: (x) => console.log('[seed] ' + x) }).catch((e) => console.log('[seed] stopped: ' + e.message));
    }
    if (HOST === '127.0.0.1') console.log('Only this computer can connect. Set HOST=0.0.0.0 to allow your local network.');
  });
}

module.exports = { server, rooms };
