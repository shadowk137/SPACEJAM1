'use strict';
// Fill the library with music that is free to share: public-domain and Creative
// Commons (BY / BY-SA) recordings from the Internet Archive. Each track keeps its
// licence and a link back to its page, which the app shows (the licences need credit).
//
//   npm run seed                 add up to SEED_COUNT songs (default 40)
//   SEED_COUNT=100 npm run seed  add more
//
// Safe to run again: songs already in the library are skipped.

const IA = process.env.IA_BASE || 'https://archive.org';
const MAX_FILE = 20 * 1024 * 1024;
const LICENSE_OK = /publicdomain|creativecommons\.org\/(licenses\/(by|by-sa)\/|publicdomain\/)/i;

// Collections of music the artists chose to release openly.
const QUERY = [
  'mediatype:audio',
  '(collection:netlabels OR collection:opensource_audio OR collection:audio_music)',
  '(licenseurl:*publicdomain* OR licenseurl:*creativecommons.org/licenses/by/* OR licenseurl:*creativecommons.org/licenses/by-sa/*)',
].join(' AND ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'SpaceJam-seed/1.0' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.json();
}
const one = (v) => (Array.isArray(v) ? v[0] : v) || '';
function lengthMs(v) {
  if (!v) return 0;
  const s = String(v);
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s) * 1000);
  const p = s.split(':').map(Number);
  if (p.some(Number.isNaN)) return 0;
  return Math.round(p.reduce((a, x) => a * 60 + x, 0) * 1000);
}
function licenseName(url) {
  if (/publicdomain/i.test(url)) return 'Public domain';
  const m = /licenses\/(by(?:-sa)?)\/([\d.]+)/i.exec(url);
  return m ? `CC ${m[1].toUpperCase()} ${m[2]}` : url;
}

async function seed({ count = Number(process.env.SEED_COUNT) || 40, perItem = 2, log = console.log } = {}) {
  const library = require('../library');
  let added = 0, page = 1;
  log(`Seeding the library with up to ${count} free-to-share songs from the Internet Archive…`);
  while (added < count && page <= 10) {
    const qs = new URLSearchParams({ q: QUERY, rows: '50', page: String(page), output: 'json', 'sort[]': 'downloads desc' });
    for (const f of ['identifier', 'title', 'creator', 'licenseurl']) qs.append('fl[]', f);
    let docs;
    try { docs = (await getJson(`${IA}/advancedsearch.php?${qs}`)).response.docs || []; } catch (e) { log('Search failed: ' + e.message); break; }
    if (!docs.length) break;
    for (const doc of docs) {
      if (added >= count) break;
      const lic = one(doc.licenseurl);
      if (!LICENSE_OK.test(lic)) continue;
      let meta;
      try { meta = await getJson(`${IA}/metadata/${encodeURIComponent(doc.identifier)}`); } catch (e) { continue; }
      const files = (meta.files || []).filter((f) => /^(VBR MP3|128Kbps MP3|MP3|64Kbps MP3)$/i.test(f.format || '') && Number(f.size || 0) < MAX_FILE && Number(f.size || 0) > 50000);
      let fromItem = 0;
      for (const f of files) {
        if (fromItem >= perItem || added >= count) break;
        const pageUrl = `https://archive.org/details/${doc.identifier}`;
        const srcKey = `${pageUrl}#${f.name}`;
        if (library.hasSource(srcKey)) { fromItem++; continue; }
        try {
          const r = await fetch(`${IA}/download/${encodeURIComponent(doc.identifier)}/${f.name.split('/').map(encodeURIComponent).join('/')}`);
          if (!r.ok) continue;
          const buf = Buffer.from(await r.arrayBuffer());
          if (buf.length > MAX_FILE) continue;
          const title = one(f.title) || f.name.replace(/\.[^.]+$/, '').replace(/^\d+[\s._-]*/, '').replace(/_/g, ' ');
          const { duplicate } = library.addAudio(buf, {
            title, artist: one(f.creator) || one(doc.creator) || one(meta.metadata && meta.metadata.creator) || 'Unknown artist',
            album: one(doc.title), license: licenseName(lic), source: 'archive.org', sourceUrl: srcKey,
            duration: lengthMs(f.length), addedBy: 'Library',
          });
          fromItem++;
          if (!duplicate) { added++; log(`  + ${title} (${licenseName(lic)})`); }
        } catch (e) { /* skip this file */ }
        await sleep(250); // be gentle with the Archive
      }
    }
    page++;
  }
  log(`Done: added ${added} song${added === 1 ? '' : 's'}. Library now has ${library.stats().count}.`);
  return added;
}

module.exports = { seed };
if (require.main === module) seed().catch((e) => { console.error(e); process.exit(1); });
