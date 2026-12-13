'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const os = require('node:os');
const fs = require('node:fs');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sj-test-'));
const WebSocket = require('ws');

let mock, mockPort, mockCalls, proc, base, wsBase;

function startMock() {
  mockCalls = { search: 0, videos: 0, oembed: 0 };
  mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/youtube/v3/search') {
      mockCalls.search += 1;
      const q = u.searchParams.get('q');
      if (q === 'quota') return json(403, { error: { message: 'quota', errors: [{ reason: 'quotaExceeded' }] } });
      if (q === 'nothing') return json(200, { items: [] });
      return json(200, {
        items: [
          { id: { videoId: 'AAAAAAAAAAA' }, snippet: { title: 'Blinding Lights &amp; Friends &#39;24', channelTitle: 'The Weeknd - Topic' } },
          { id: { videoId: 'NOEMBED0000' }, snippet: { title: 'Blocked', channelTitle: 'Someone' } },
          { id: { videoId: 'BBBBBBBBBBB' }, snippet: { title: 'Second', channelTitle: 'Chan' } },
        ],
      });
    }
    if (u.pathname === '/youtube/v3/playlistItems') {
      return json(200, { items: ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'NOEMBED0000'].map((id) => ({ snippet: { resourceId: { videoId: id } } })) });
    }
    if (u.pathname === '/youtube/v3/videos') {
      mockCalls.videos += 1;
      const ids = u.searchParams.get('id').split(',');
      return json(200, { items: ids.map((id) => ({ id, snippet: { title: 'PL ' + id, channelTitle: 'PL Artist - Topic' }, contentDetails: { duration: 'PT3M20S' }, status: { embeddable: id !== 'NOEMBED0000' } })) });
    }
    if (u.pathname === '/oembed') {
      mockCalls.oembed += 1;
      if ((u.searchParams.get('url') || '').includes('MISSING0000')) { res.writeHead(404); return res.end('nope'); }
      return json(200, { title: 'Pasted Song', author_name: 'Pasted Artist' });
    }
    res.writeHead(404); res.end();
  });
  return new Promise((resolve) => mock.listen(0, '127.0.0.1', () => { mockPort = mock.address().port; resolve(); }));
}

function startServer(extraEnv) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: {
        ...process.env,
        PORT: '0', HOST: '127.0.0.1', YOUTUBE_API_KEY: 'test-key',
        YT_API_BASE: `http://127.0.0.1:${mockPort}/youtube/v3`,
        YT_OEMBED_BASE: `http://127.0.0.1:${mockPort}/oembed`,
        DATA_DIR: DATA, SEED_ON_START: '0', UPLOAD_MAX_MB: '1',
        ...extraEnv,
      },
    });
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
      const m = /http:\/\/[\w.]+:(\d+)\//.exec(out);
      if (m) resolve({ p, port: Number(m[1]) });
    });
    p.stderr.on('data', (d) => process.stderr.write(d));
    p.on('error', reject);
  });
}

before(async () => {
  await startMock();
  const s = await startServer();
  proc = s.p;
  base = `http://127.0.0.1:${s.port}`;
  wsBase = `ws://127.0.0.1:${s.port}/ws`;
});
after(() => { proc && proc.kill(); mock && mock.close(); fs.rmSync(DATA, { recursive: true, force: true }); });

/* A tiny WebSocket client that remembers every message it has seen. */
function client(name, room) {
  const ws = new WebSocket(wsBase);
  const c = { ws, msgs: [], state: null, members: [], chat: [] };
  c.ready = new Promise((resolve, reject) => {
    ws.on('open', () => ws.send(JSON.stringify({ type: 'join', room, name })));
    ws.on('error', reject);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      c.msgs.push(m);
      if (m.type === 'state') c.state = m;
      if (m.type === 'members') c.members = m.members;
      if (m.type === 'welcome') { c.members = m.members; c.you = m.you; }
      if (m.type === 'chat') c.chat.push(m);
      if (m.type === 'welcome') resolve(m);
      if (m.type === 'error' && !m.soft) resolve(m);
      c.waiters = (c.waiters || []).filter((w) => !w(m));
    });
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.until = (pred, ms = 2000) => new Promise((resolve, reject) => {
    c.waiters = c.waiters || [];
    const t = setTimeout(() => reject(new Error('timeout waiting for message')), ms);
    const check = (m) => { if (pred(m)) { clearTimeout(t); resolve(m); return true; } return false; };
    c.waiters.push(check);
  });
  return c;
}
const track = (id, extra) => ({ id, title: 'T ' + id, artist: 'A', duration: 200000, ...extra });
const nextState = (c, pred = () => true) => c.until((m) => m.type === 'state' && pred(m));
let roomN = 0;
const newRoom = () => 'TEST-' + (++roomN);

/* ───────────── rooms ───────────── */

test('two people join the same room and see each other', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  await a.until((m) => m.type === 'members' && m.members.length === 2);
  assert.deepEqual(b.members.map((x) => x.name).sort(), ['Ana', 'Ben']);
  assert.notEqual(a.you.color, b.you.color);
  a.ws.close(); b.ws.close();
});

test('first song added starts playing for everyone', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  const seen = nextState(b, (m) => m.queue.length === 1);
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  const s = await seen;
  assert.equal(s.index, 0);
  assert.equal(s.playing, true);
  assert.equal(s.queue[0].addedBy, 'Ana');
  assert.equal(s.queue[0].thumb, 'https://i.ytimg.com/vi/AAAAAAAAAAA/mqdefault.jpg');
  a.ws.close(); b.ws.close();
});

test('adding a second song queues it without interrupting', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  await nextState(a, (m) => m.queue.length === 1);
  a.send({ type: 'add', track: track('BBBBBBBBBBB') });
  const s = await nextState(a, (m) => m.queue.length === 2);
  assert.equal(s.index, 0);
  a.send({ type: 'add', track: track('CCCCCCCCCCC'), playNow: true });
  const s2 = await nextState(a, (m) => m.queue.length === 3);
  assert.equal(s2.index, 2);
  assert.ok(s2.playId > s.playId);
  a.ws.close();
});

test('pause freezes the position and resume continues from it', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  await nextState(a, (m) => m.queue.length === 1);
  await new Promise((r) => setTimeout(r, 300));
  a.send({ type: 'toggle' });
  const paused = await nextState(a, (m) => m.playing === false);
  assert.ok(paused.pos >= 250 && paused.pos < 900, `pos was ${paused.pos}`);
  await new Promise((r) => setTimeout(r, 300));
  a.send({ type: 'toggle' });
  const resumed = await nextState(a, (m) => m.playing === true);
  assert.ok(Math.abs(resumed.pos - paused.pos) < 100, 'resume starts where pause stopped');
  assert.equal(resumed.playId, paused.playId, 'resuming does not reload the song');
  a.ws.close();
});

test('seek moves everyone, clamped to the song length', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA', { duration: 100000 }) });
  await nextState(b, (m) => m.queue.length === 1);
  a.send({ type: 'seek', pos: 42000 });
  const s = await nextState(b, (m) => m.pos >= 42000 && m.pos < 43000);
  assert.ok(s.playing);
  a.send({ type: 'seek', pos: 9999999 });
  const e = await nextState(b, (m) => m.pos >= 99000);
  assert.ok(e.pos <= 100500);
  a.ws.close(); b.ws.close();
});

test('next, previous and jump-to-song', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  for (const id of ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC']) a.send({ type: 'add', track: track(id) });
  await nextState(a, (m) => m.queue.length === 3);
  a.send({ type: 'next' });
  assert.equal((await nextState(a, (m) => m.index === 1)).index, 1);
  a.send({ type: 'play', index: 2 });
  assert.equal((await nextState(a, (m) => m.index === 2)).index, 2);
  await new Promise((r) => setTimeout(r, 3200)); // past the 3 s "restart" window
  a.send({ type: 'prev' });
  const restart = await nextState(a, (m) => m.pos < 500);
  assert.equal(restart.index, 2, 'prev after 3s restarts the same song');
  a.send({ type: 'prev' });
  assert.equal((await nextState(a, (m) => m.index === 1)).index, 1, 'prev near the start goes back a song');
  a.send({ type: 'play', index: 99 }); // ignored
  a.send({ type: 'play', index: -1 }); // ignored
  a.send({ type: 'chat', text: 'sync check' });
  await a.until((m) => m.type === 'chat' && m.text === 'sync check');
  assert.equal(a.state.index, 1);
  a.ws.close();
});

test('every listener reports the song ending, the room only advances once', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  a.send({ type: 'add', track: track('BBBBBBBBBBB') });
  a.send({ type: 'add', track: track('CCCCCCCCCCC') });
  const s0 = await nextState(b, (m) => m.queue.length === 3);
  a.send({ type: 'ended', playId: s0.playId });
  b.send({ type: 'ended', playId: s0.playId });
  b.send({ type: 'ended', playId: s0.playId });
  await nextState(b, (m) => m.index === 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(b.state.index, 1, 'duplicate reports must not skip a song');
  assert.equal(b.state.playId, s0.playId + 1);
  a.send({ type: 'ended', playId: s0.playId }); // stale
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(a.state.index, 1, 'stale reports are ignored');
  a.ws.close(); b.ws.close();
});

test('same song queued twice in a row is not skipped by late end reports', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  a.send({ type: 'add', track: track('BBBBBBBBBBB') });
  const s0 = await nextState(b, (m) => m.queue.length === 3);
  a.send({ type: 'ended', playId: s0.playId });
  await nextState(b, (m) => m.index === 1);
  b.send({ type: 'ended', playId: s0.playId }); // slow client, old play
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(b.state.index, 1);
  a.ws.close(); b.ws.close();
});

test('end of queue stops, and adding a song afterwards starts it', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  const s0 = await nextState(a, (m) => m.queue.length === 1);
  a.send({ type: 'ended', playId: s0.playId });
  const done = await nextState(a, (m) => m.ended === true);
  assert.equal(done.playing, false);
  assert.equal(done.pos, 0);
  a.send({ type: 'add', track: track('BBBBBBBBBBB') });
  const s2 = await nextState(a, (m) => m.queue.length === 2);
  assert.equal(s2.index, 1);
  assert.equal(s2.playing, true);
  assert.equal(s2.ended, false);
  a.ws.close();
});

test('a blocked song is swapped for another upload, then skipped when none works', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA', { title: 'Locked' }) });
  a.send({ type: 'add', track: track('CCCCCCCCCCC') });
  const s0 = await nextState(a, (m) => m.queue.length === 2);
  a.send({ type: 'ended', playId: s0.playId, error: 150 });
  a.send({ type: 'ended', playId: s0.playId, error: 150 }); // a second listener reports the same failure
  const s1 = await nextState(a, (m) => m.queue[0].id === 'BBBBBBBBBBB');
  assert.equal(s1.index, 0);
  assert.equal(s1.queue.length, 2, 'duplicate reports do not swap twice');
  assert.equal(s1.playing, true);
  assert.ok(a.chat.find((c) => c.system && /trying another version/.test(c.text)));
  a.send({ type: 'ended', playId: s1.playId, error: 150 }); // the replacement fails too
  const s2 = await nextState(a, (m) => m.index === 1);
  assert.equal(s2.queue[1].id, 'CCCCCCCCCCC');
  const note = a.chat.find((c) => c.system && /Skipped/.test(c.text));
  assert.ok(note && /Second/.test(note.text));
  a.ws.close();
});

test('removing songs keeps the current song correct', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  for (const id of ['AAAAAAAAAAA', 'BBBBBBBBBBB', 'CCCCCCCCCCC', 'DDDDDDDDDDD']) a.send({ type: 'add', track: track(id) });
  await nextState(a, (m) => m.queue.length === 4);
  a.send({ type: 'play', index: 2 });
  const s2 = await nextState(a, (m) => m.index === 2);
  a.send({ type: 'remove', index: 0 }); // before current: current shifts down
  const s3 = await nextState(a, (m) => m.queue.length === 3);
  assert.equal(s3.index, 1);
  assert.equal(s3.queue[s3.index].id, 'CCCCCCCCCCC');
  assert.equal(s3.playId, s2.playId, 'current song keeps playing');
  a.send({ type: 'remove', index: 2 }); // after current: nothing changes
  const s4 = await nextState(a, (m) => m.queue.length === 2);
  assert.equal(s4.queue[s4.index].id, 'CCCCCCCCCCC');
  a.send({ type: 'remove', index: 1 }); // the current (last) one
  const s5 = await nextState(a, (m) => m.queue.length === 1);
  assert.equal(s5.playing, false);
  assert.equal(s5.ended, true);
  a.send({ type: 'remove', index: 0 });
  const s6 = await nextState(a, (m) => m.queue.length === 0);
  assert.equal(s6.index, -1);
  assert.equal(s6.playing, false);
  a.ws.close();
});

test('removing the current song starts the next one', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  for (const id of ['AAAAAAAAAAA', 'BBBBBBBBBBB']) a.send({ type: 'add', track: track(id) });
  const s0 = await nextState(a, (m) => m.queue.length === 2);
  a.send({ type: 'remove', index: 0 });
  const s1 = await nextState(a, (m) => m.queue.length === 1);
  assert.equal(s1.index, 0);
  assert.equal(s1.queue[0].id, 'BBBBBBBBBBB');
  assert.equal(s1.playing, true);
  assert.ok(s1.playId > s0.playId);
  a.ws.close();
});

test('late joiners get the live position and the chat history', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  a.send({ type: 'chat', text: 'hello room' });
  await a.until((m) => m.type === 'chat' && m.text === 'hello room');
  await new Promise((r) => setTimeout(r, 400));
  const late = client('Cleo', room);
  const w = await late.ready;
  assert.equal(w.chat.length, 1);
  assert.equal(w.chat[0].text, 'hello room');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(late.state.playing, true);
  assert.ok(late.state.pos >= 350, `pos ${late.state.pos}`);
  a.ws.close(); late.ws.close();
});

test('the song clock pauses while the room is empty', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  await nextState(a, (m) => m.queue.length === 1);
  a.ws.close();
  await new Promise((r) => setTimeout(r, 700));
  const b = client('Ben', room); await b.ready;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(b.state.playing, false);
  assert.ok(b.state.pos < 400, `pos ${b.state.pos}`);
  b.ws.close();
});

test('bad input is ignored or rejected', async () => {
  const bad = client('Eve', 'x'); // too short
  const err = await bad.ready;
  assert.equal(err.type, 'error');

  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: { id: 'not-an-id', title: 'x' } });
  a.send({ type: 'add', track: null });
  a.send({ type: 'add', track: track('AAAAAAAAAAA', { title: 'x'.repeat(500), duration: 'NaN' }) });
  const s = await nextState(a, (m) => m.queue.length === 1);
  assert.equal(s.queue[0].title.length, 200);
  assert.equal(s.queue[0].duration, 0);
  a.ws.send('not json');
  a.send({ type: 'chat', text: '   ' });
  a.send({ type: 'who-knows' });
  a.send({ type: 'chat', text: 'still alive' });
  await a.until((m) => m.type === 'chat' && m.text === 'still alive');
  a.ws.close();
});

test('time sync replies with the server clock', async () => {
  const a = client('Ana', newRoom()); await a.ready;
  const t0 = Date.now();
  a.send({ type: 'ping', t0 });
  const p = await a.until((m) => m.type === 'pong');
  assert.equal(p.t0, t0);
  assert.ok(Math.abs(p.ts - Date.now()) < 1000);
  a.ws.close();
});

test('cross-site WebSocket connections are refused', async () => {
  const ws = new WebSocket(wsBase, { headers: { Origin: 'https://evil.example' } });
  const result = await new Promise((resolve) => {
    ws.on('open', () => resolve('open'));
    ws.on('error', () => resolve('refused'));
    ws.on('unexpected-response', () => resolve('refused'));
  });
  assert.equal(result, 'refused');
});

/* ───────────── HTTP ───────────── */

test('search maps results, decodes titles, drops non-embeddable videos, and caches', async () => {
  const before = mockCalls.search;
  const r = await fetch(`${base}/api/search?q=${encodeURIComponent('blinding lights')}`);
  assert.equal(r.status, 200);
  const { results } = await r.json();
  assert.deepEqual(results.map((x) => x.id), ['AAAAAAAAAAA', 'BBBBBBBBBBB']);
  assert.equal(results[0].title, 'Blinding Lights & Friends \'24');
  assert.equal(results[0].artist, 'The Weeknd');
  assert.equal(results[0].duration, 200000);
  assert.equal(results[0].thumb, 'https://i.ytimg.com/vi/AAAAAAAAAAA/mqdefault.jpg');
  await fetch(`${base}/api/search?q=${encodeURIComponent('Blinding Lights')}`);
  assert.equal(mockCalls.search - before, 1, 'second search is served from the cache');
});

test('search with no results falls back and returns an empty list', async () => {
  const r = await fetch(`${base}/api/search?q=nothing`);
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).results, []);
});

test('search quota errors become a friendly message', async () => {
  const r = await fetch(`${base}/api/search?q=quota`);
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /limit/i);
});

test('search validates input', async () => {
  assert.equal((await fetch(`${base}/api/search?q=`)).status, 400);
});

test('pasted links resolve without searching', async () => {
  const before = mockCalls.search;
  for (const link of [
    'https://www.youtube.com/watch?v=AAAAAAAAAAA',
    'https://youtu.be/AAAAAAAAAAA?si=abc',
    'https://www.youtube.com/watch?list=PL1&v=AAAAAAAAAAA',
    'https://www.youtube.com/shorts/AAAAAAAAAAA',
  ]) {
    const r = await fetch(`${base}/api/resolve?url=${encodeURIComponent(link)}`);
    assert.equal(r.status, 200, link);
    const { results } = await r.json();
    assert.equal(results[0].id, 'AAAAAAAAAAA');
    assert.equal(results[0].title, 'Pasted Song');
  }
  assert.equal(mockCalls.search, before);
  assert.equal((await fetch(`${base}/api/resolve?url=${encodeURIComponent('https://example.com/x')}`)).status, 400);
  assert.equal((await fetch(`${base}/api/resolve?url=${encodeURIComponent('https://youtu.be/MISSING0000')}`)).status, 404);
});

test('config reports whether search is available', async () => {
  assert.equal((await (await fetch(`${base}/api/config`)).json()).search, true);
});

test('static files are served, and path traversal is not', async () => {
  const idx = await fetch(`${base}/`);
  assert.equal(idx.status, 200);
  assert.match(idx.headers.get('content-type'), /text\/html/);
  assert.equal(idx.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/%2e%2e%2f.env']) {
    const r = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: new URL(base).port, path: p, method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode); });
      req.end();
    });
    assert.ok(r === 403 || r === 404 || r === 400, `${p} -> ${r}`);
  }
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
});

test('without an API key, search is off but links still work', async () => {
  const s = await startServer({ YOUTUBE_API_KEY: '' });
  try {
    const b = `http://127.0.0.1:${s.port}`;
    assert.equal((await (await fetch(`${b}/api/config`)).json()).search, false);
    const r = await fetch(`${b}/api/search?q=x`);
    assert.equal(r.status, 503);
    const ok = await fetch(`${b}/api/resolve?url=${encodeURIComponent('https://youtu.be/AAAAAAAAAAA')}`);
    assert.equal(ok.status, 200);
  } finally { s.p.kill(); }
});

test('the room keeps a galaxy of every song added, with play counts', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA', { title: 'One' }) });
  a.send({ type: 'add', track: track('BBBBBBBBBBB', { title: 'Two' }) });
  const g1 = await a.until((m) => m.type === 'galaxy' && m.songs.length === 2);
  assert.equal(g1.songs.find((x) => x.id === 'AAAAAAAAAAA').plays, 1, 'the first song auto-played');
  assert.equal(g1.songs[0].addedBy, 'Ana');
  a.send({ type: 'play', index: 1 });
  const g2 = await a.until((m) => m.type === 'galaxy' && m.songs.find((x) => x.id === 'BBBBBBBBBBB').plays === 1);
  assert.ok(g2);
  a.send({ type: 'remove', index: 0 });
  const b = client('Ben', room); await b.ready;
  const g3 = b.msgs.find((m) => m.type === 'galaxy') || await b.until((m) => m.type === 'galaxy');
  assert.equal(g3.songs.length, 2, 'removed songs stay in the galaxy for late joiners');
  a.ws.close(); b.ws.close();
});

test('a playlist link loads its embeddable songs, and addMany queues them', async () => {
  const r = await fetch(`${base}/api/playlist?url=${encodeURIComponent('https://www.youtube.com/playlist?list=PLabcdefghij123')}`);
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual(d.results.map((x) => x.id), ['AAAAAAAAAAA', 'BBBBBBBBBBB']);
  assert.equal(d.results[0].artist, 'PL Artist');
  const bad = await fetch(`${base}/api/playlist?url=${encodeURIComponent('https://example.com')}`);
  assert.equal(bad.status, 400);
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  a.send({ type: 'addMany', tracks: d.results });
  const s1 = await nextState(a, (m) => m.queue.length === 2);
  assert.equal(s1.index, 0);
  assert.equal(s1.playing, true);
  a.ws.close();
});

/* ── music library ── */
const fakeMp3 = (tag, n = 4000) => Buffer.concat([Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00', 'latin1'), Buffer.from(tag), Buffer.alloc(n, 7)]);
async function upload(room, body, headers = {}) {
  const r = await fetch(`${base}/api/upload`, { method: 'POST', body, headers: { 'X-Room': room, 'X-Title': encodeURIComponent('My Song'), 'X-Artist': encodeURIComponent('Me & Co'), 'X-Name': 'Ana', 'X-Duration': '61000', ...headers } });
  return { status: r.status, body: await r.json() };
}

test('uploads go into the library, are deduplicated, checked, and need a live room', async () => {
  const room = newRoom();
  assert.equal((await upload(room, fakeMp3('x'))).status, 403, 'no one is in that room');
  const a = client('Ana', room); await a.ready;
  const up = await upload(room, fakeMp3('one'));
  assert.equal(up.status, 201);
  assert.match(up.body.track.id, /^lib-\d+$/);
  assert.equal(up.body.track.title, 'My Song');
  assert.equal(up.body.track.artist, 'Me & Co');
  assert.equal(up.body.track.duration, 61000);
  const again = await upload(room, fakeMp3('one'));
  assert.equal(again.status, 200); assert.equal(again.body.duplicate, true); assert.equal(again.body.track.id, up.body.track.id);
  assert.equal((await upload(room, Buffer.from('<html>not audio</html>'))).status, 415);
  assert.equal((await upload(room, fakeMp3('big', 2 * 1024 * 1024))).status, 413);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(3000, 1)]);
  const m4 = await upload(room, mp4, { 'X-Title': 'Video Song' });
  assert.equal(m4.status, 201);
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.ok(cfg.library >= 2);
  a.ws.close();
});

test('library search and streaming with seeking (Range requests)', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const body = fakeMp3('stream-me', 10000);
  const up = await upload(room, body, { 'X-Title': encodeURIComponent('Zebra Waltz'), 'X-Artist': 'Orchestra' });
  const n = up.body.track.id.slice(4);
  const found = await (await fetch(`${base}/api/library?q=zebra`)).json();
  assert.equal(found.results.length, 1); assert.equal(found.results[0].title, 'Zebra Waltz'); assert.equal(found.results[0].src, 'lib');
  assert.equal((await (await fetch(`${base}/api/library?q=${encodeURIComponent('%_')}`)).json()).results.length, 0, 'wildcards are literal');
  const all = await (await fetch(`${base}/api/library`)).json();
  assert.ok(all.results.length >= 1 && all.total >= 1);
  const full = await fetch(`${base}/media/${n}`);
  assert.equal(full.status, 200); assert.equal(full.headers.get('content-type'), 'audio/mpeg');
  assert.ok(Buffer.from(await full.arrayBuffer()).equals(body));
  const part = await fetch(`${base}/media/${n}`, { headers: { Range: 'bytes=10-19' } });
  assert.equal(part.status, 206); assert.equal(part.headers.get('content-range'), `bytes 10-19/${body.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(body.subarray(10, 20)));
  assert.equal((await fetch(`${base}/media/${n}`, { headers: { Range: `bytes=${body.length + 5}-` } })).status, 416);
  assert.equal((await fetch(`${base}/media/999999`)).status, 404);
  a.ws.close();
});

test('library songs play in rooms; the server fills in their details itself', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const up = await upload(room, fakeMp3('room-song'), { 'X-Title': 'Real Title' });
  a.send({ type: 'add', track: { id: up.body.track.id, title: 'FAKE', url: 'https://evil.example/x.mp3' } });
  const s1 = await nextState(a, (m) => m.queue.length === 1);
  assert.equal(s1.queue[0].title, 'Real Title');
  assert.equal(s1.queue[0].src, 'lib');
  assert.match(s1.queue[0].url, /^\/media\/\d+$/);
  a.send({ type: 'add', track: { id: 'lib-999999' } });
  a.send({ type: 'ended', playId: s1.playId, error: 'media' }); // a broken library file is skipped, not swapped for YouTube
  const s2 = await nextState(a, (m) => m.playId > s1.playId);
  assert.equal(s2.queue.length, 1, 'unknown library ids are refused');
  assert.ok(a.chat.find((c) => c.system && /Skipped/.test(c.text)));
  a.ws.close();
});

test('the galaxy can be reset: empty, from the queue, or from the whole library', async () => {
  const room = newRoom();
  const a = client('Ana', room); await a.ready;
  const b = client('Ben', room); await b.ready;
  a.send({ type: 'add', track: track('AAAAAAAAAAA') });
  a.send({ type: 'add', track: track('BBBBBBBBBBB') });
  a.send({ type: 'remove', index: 1 });
  await b.until((m) => m.type === 'galaxy' && m.songs.length === 2);
  a.send({ type: 'resetGalaxy', mode: 'empty' });
  const e = await b.until((m) => m.type === 'galaxy' && m.reset);
  assert.equal(e.songs.length, 0); assert.deepEqual(e.reset, { by: 'Ana', mode: 'empty' });
  a.send({ type: 'resetGalaxy', mode: 'queue' });
  const q = await b.until((m) => m.type === 'galaxy' && m.reset && m.reset.mode === 'queue');
  assert.deepEqual(q.songs.map((x) => x.id), ['AAAAAAAAAAA']);
  a.send({ type: 'resetGalaxy', mode: 'library' });
  const l = await b.until((m) => m.type === 'galaxy' && m.reset && m.reset.mode === 'library');
  const total = (await (await fetch(`${base}/api/library`)).json()).total;
  assert.equal(l.songs.length, Math.min(total, 300)); assert.ok(l.songs.every((x) => x.src === 'lib'));
  assert.ok(b.chat.find((c) => c.system && /filled the galaxy/.test(c.text)));
  a.ws.close(); b.ws.close();
});

test('seed script fills the library from the Internet Archive, only with open licences, and is safe to re-run', async () => {
  const mp3 = (k) => fakeMp3('seed-' + k, 6000);
  const ia = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const json = (b) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (u.pathname === '/advancedsearch.php') {
      if (u.searchParams.get('page') !== '1') return json({ response: { docs: [] } });
      return json({ response: { docs: [
        { identifier: 'openalbum', title: 'Open Album', creator: 'Free Band', licenseurl: 'http://creativecommons.org/licenses/by/3.0/' },
        { identifier: 'ncalbum', title: 'NC Album', creator: 'X', licenseurl: 'http://creativecommons.org/licenses/by-nc/3.0/' },
        { identifier: 'pdalbum', title: 'Old Album', creator: ['Old Singer'], licenseurl: 'http://creativecommons.org/publicdomain/mark/1.0/' },
      ] } });
    }
    if (u.pathname.startsWith('/metadata/')) {
      const id = u.pathname.split('/')[2];
      return json({ metadata: { creator: 'Meta' }, files: [
        { name: `01_${id}_one.mp3`, format: 'VBR MP3', size: '60000', length: '3:05', title: `${id} one` },
        { name: `02_${id}_two.mp3`, format: 'VBR MP3', size: '60000', length: '125.5' },
        { name: `03_${id}_three.mp3`, format: 'VBR MP3', size: '60000' },
        { name: `${id}.flac`, format: 'Flac', size: '900000' },
      ] });
    }
    if (u.pathname.startsWith('/download/')) { res.writeHead(200); return res.end(mp3(u.pathname)); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => ia.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sj-seed-'));
  const run = () => new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(__dirname, '..', 'scripts', 'seed.js')], { env: { ...process.env, DATA_DIR: dir, IA_BASE: `http://127.0.0.1:${ia.address().port}`, SEED_COUNT: '10' } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => resolve(out));
  });
  try {
    const out1 = await run();
    assert.match(out1, /added 4 songs/, out1);
    assert.doesNotMatch(out1, /NC Album|ncalbum/);
    const out2 = await run();
    assert.match(out2, /added 0 songs/, out2);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'library.db'));
    const rows = db.prepare('SELECT title, artist, license, source, source_url, duration_ms FROM tracks ORDER BY id').all();
    db.close();
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map((r) => r.license), ['CC BY 3.0', 'CC BY 3.0', 'Public domain', 'Public domain']);
    assert.equal(rows[0].title, 'openalbum one'); assert.equal(rows[0].duration_ms, 185000);
    assert.equal(rows[1].title, 'openalbum two'); assert.equal(rows[1].duration_ms, 125500);
    assert.equal(rows[2].artist, 'Old Singer');
    assert.ok(rows.every((r) => r.source === 'archive.org' && r.source_url.startsWith('https://archive.org/details/')));
  } finally { ia.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
