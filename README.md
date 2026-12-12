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
