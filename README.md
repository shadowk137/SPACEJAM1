# SpaceJam (YouTube edition)

Listen to music together in a shared room, picked from an interactive music galaxy.
Songs play through the official YouTube embedded player; a small Node server keeps everyone in sync (play, pause, seek, queue, chat). **Nobody needs a paid account.**

## 1. Get a YouTube API key (free, ~3 minutes)
1. Go to https://console.cloud.google.com and create a project.
2. APIs & Services > Library > enable **YouTube Data API v3**.
3. APIs & Services > Credentials > Create credentials > **API key**. Restrict it to YouTube Data API v3.
4. Copy `.env.example` to `.env` and paste the key: `YOUTUBE_API_KEY=...`

No key? The app still works: paste YouTube links into the search box instead of searching.

## 2. Run
```
npm install
npm start
```
Open **http://127.0.0.1:8888/** (not the file directly: YouTube's player needs http).
Click "Start a room", then share the invite link (the pill at the top).

## 3. Friends
- Same Wi-Fi: run with `HOST=0.0.0.0 npm start` and share `http://<your-LAN-IP>:8888/?room=CODE`.
- Different places: deploy to a host that supports WebSockets (e.g. Render, Railway, Fly.io) with `YOUTUBE_API_KEY` set, or use a tunnel (cloudflared / ngrok). Behind a proxy set `TRUST_PROXY=1`.

## Notes
- Search costs YouTube quota (about 100 searches/day free), so it runs only on Enter and results are cached.
- The key stays on the server, never in the browser.
- Keep the player visible, ads may play, and don't download audio (YouTube terms).
- Tests: `npm test`

## Hosting it so friends in other countries can join (Render, free)
1. Push this repo to GitHub (never commit `.env`).
2. Go to https://render.com, sign in with GitHub, then New > **Blueprint** (or New > Web Service) and pick this repo. `render.yaml` sets everything up.
3. When asked, set the `YOUTUBE_API_KEY` environment variable to your key.
4. Wait for the deploy. Render gives you an address like `https://spacejam.onrender.com`.
5. Open it, start a room, and send friends the invite link. HTTPS and WebSockets work automatically.

Notes: the free plan sleeps after ~15 minutes without visitors (the first load then takes ~30 s) and rooms live in memory, so a restart clears them.

## Panel
Drag the left edge of the side panel to resize it, or press "Wider". The queue shows who added each song; anyone in the room can add, play or remove songs.

## Songs that will not play
Labels often block embedding of official videos. Search prefers auto-generated "Topic" audio uploads, which usually play. Set `REGION` in `.env` (default IN) to your country. If one is still blocked, remove it from the queue and pick another result.

## The galaxy
Nothing is pre-made. The galaxy starts empty, and every song anyone adds becomes a node, with its artist around the centre ("Our room"). Nodes swell as songs are played, the song playing right now pulses, and a ring plus a note appears when something new joins. Paste a YouTube **playlist** link in the search box to add up to 100 songs at once (needs the API key).

## Music library (no YouTube needed)
SpaceJam has its own music library: a SQLite database (`data/library.db`) plus the audio files (`data/audio/`). Library songs play straight from your server, so they never get blocked, have no ads, and stay in sync very precisely.

- **Free songs, already there.** The first time the server starts with an empty library, it downloads about 40 songs that are free to share (public domain and Creative Commons BY / BY-SA) from the Internet Archive. Run `npm run seed` any time to add more (`SEED_COUNT=100 npm run seed`). It never adds the same song twice. Each song keeps its licence and a link to its source, shown in the player, because these licences require credit.
- **Upload your own.** Press **Upload** in the panel and pick MP3, MP4/M4A, OGG, WAV, FLAC or WebM files (30 MB each by default). Name files `Artist - Title.mp3` and the artist and title are filled in. Uploads go into the library for everyone and straight into the queue. Only upload music you have the right to share, and keep rooms private (invite link only).
- **Search it** with the **Library** tab. Press Enter on an empty search to see everything.

Settings in `.env`: `DATA_DIR`, `SEED_ON_START`, `SEED_COUNT`, `UPLOAD_MAX_MB`, `LIBRARY_MAX_MB` (see `.env.example`). Needs Node 22.13 or newer.

**Keeping the library on a host:** the library lives in `DATA_DIR`. On your own PC it stays forever. On Render's **free** plan the disk is wiped on every restart, so the free songs are downloaded again and **uploads are lost**. To keep uploads there, add a Render persistent disk (a paid add-on) mounted at `/var/data` and set `DATA_DIR=/var/data`.

## Resetting the galaxy
Press **✦ Galaxy** at the top left. It resets the galaxy for everyone in the room:
- **Start fresh**: empty; it grows again from the songs you add and play next.
- **From the queue**: only the songs in the queue right now.
- **Whole library**: every library song, so you can explore and click to play.
