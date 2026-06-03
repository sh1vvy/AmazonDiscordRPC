# Amazon Music Discord Rich Presence

Discord Rich Presence for the Amazon Music web player. Shows what you're listening to in your Discord status — title, artist, album art, progress bar, artist photo overlay — the same way Spotify does it.

```
┌────────────────────────────────────────────────────────┐
│ Listening to Martin Garrix & Ed Sheeran on Amazon Music│
├────────────────────────────────────────────────────────┤
│ ┌────────┐  Repeat It                                  │
│ │ album  │  Martin Garrix & Ed Sheeran                 │
│ │  art   │  ●━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━         │
│ │   ⊙    │  00:35                              03:11   │
│ └────────┘                                             │
│   ↑                                                    │
│   artist photo overlay (split for multi-artist tracks) │
└────────────────────────────────────────────────────────┘
```

## Features

- 🎵 **Live track info** — title, artist, album art update automatically as songs change
- 📊 **Progress bar** — Spotify-style with elapsed / total time, rendered using Discord's `LISTENING` activity type
- 👤 **Artist photo overlay** — small image in the corner shows the artist's photo (via Spotify API)
- 🎭 **Multi-artist composites** — for "Artist A & Artist B" tracks, the overlay is a side-by-side split of both artists' photos
- 🏷️ **Smart naming** — compact view (member list) shows the artist; expanded view keeps "on Amazon Music" branding
- ⏸️ **Hide on pause** — clears your status when music is paused
- 🚀 **Auto-start** — runs in the background via macOS LaunchAgent; no terminal needed after install
- 🔁 **Resilient** — bridge reconnects automatically if Discord restarts or starts after the bridge

## Architecture

```
   Amazon Music (Chrome tab)
              │
              │  scrape DOM
              ▼
   ┌──────────────────────┐
   │  Chrome Extension    │
   │  (content + offscreen)│
   └──────────┬───────────┘
              │  WebSocket (ws://127.0.0.1:7474)
              ▼
   ┌──────────────────────┐         ┌─────────────────┐
   │  Bridge (Node.js)    │────────►│ iTunes / Spotify│
   │  ~/AmazonDiscordRPC  │         │ / Cloudinary    │
   │      /bridge         │         └─────────────────┘
   └──────────┬───────────┘
              │  IPC (Unix socket)
              ▼
   ┌──────────────────────┐
   │  Discord desktop app │
   └──────────────────────┘
```

The extension scrapes the player UI and forwards updates over a local WebSocket. The bridge does the API enrichment (album art lookup, artist photo fetch, side-by-side composite) and talks to Discord over its native RPC IPC socket. The macOS LaunchAgent keeps the bridge running across reboots.

## Prerequisites

- **macOS** (the LaunchAgent install script is mac-specific — bridge code itself is portable, but startup integration would need rewriting for Linux/Windows)
- **Node.js** v18+ (for built-in `fetch`)
- **Google Chrome** (or any Chromium-based browser that supports MV3 extensions)
- **Discord desktop app** (RPC won't work with the browser version of Discord)
- An **Amazon Music subscription** (so the web player is usable)

## Setup

### 1. Create a Discord application

1. Go to [discord.com/developers/applications](https://discord.com/developers/applications) → **New Application**
2. Name it anything (e.g. "Amazon Music")
3. Copy the **Application ID** from General Information — this is your `DISCORD_CLIENT_ID`

### 2. (Optional) Spotify credentials for artist photos

If you skip this, the small image overlay will fall back to a static asset (see step 5).

1. Go to [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard) → **Create app**
2. Name + description: anything
3. Redirect URI: `http://127.0.0.1:8888/callback` (unused — we use client_credentials auth)
4. Which API/SDKs: **Web API**
5. After creation, open the app's settings — copy **Client ID** and **Client Secret**

### 3. (Optional) Cloudinary for multi-artist composites

If you skip this, multi-artist tracks will just show one artist's photo.

1. Sign up at [cloudinary.com](https://cloudinary.com) — free Programmable Media plan
2. Dashboard → copy your **Cloud name**
3. Settings (gear icon) → Security tab → ensure **"Fetched URL"** is **not** in *Restricted image types*
4. Save

### 4. Clone and configure the bridge

```bash
git clone https://github.com/sh1vvy/AmazonDiscordRPC.git ~/AmazonDiscordRPC
cd ~/AmazonDiscordRPC/bridge
cp .env.example .env
```

Edit `.env` and fill in your credentials:

```
DISCORD_CLIENT_ID=...           # required
SPOTIFY_CLIENT_ID=...           # optional
SPOTIFY_CLIENT_SECRET=...       # optional
CLOUDINARY_CLOUD_NAME=...       # optional
```

### 5. (Optional) Upload a fallback asset to Discord

Used when Spotify doesn't have an artist photo or when Spotify creds aren't set.

1. Discord Dev Portal → your app → **Rich Presence** → **Art Assets** → **Add Image(s)**
2. Upload any 512×512+ Amazon Music logo
3. Name it exactly `amazon_music`

### 6. Install the bridge (auto-start on boot)

```bash
cd ~/AmazonDiscordRPC/bridge
./install.sh
```

This will:
- `npm install` the dependencies
- Install a macOS LaunchAgent at `~/Library/LaunchAgents/com.amazondiscordrpc.plist`
- Start it immediately (and on every login from now on)

Logs:
- `/tmp/amazondiscordrpc.log` — track updates, API calls, normal output
- `/tmp/amazondiscordrpc.err` — errors

### 7. Load the Chrome extension

1. Open `chrome://extensions`
2. Toggle **Developer mode** (top-right)
3. Click **Load unpacked** → select `~/AmazonDiscordRPC/extension`

### 8. Done

Open [music.amazon.com](https://music.amazon.com), play a song, and check Discord. Your status should update within a few seconds.

## How it works (technical notes)

### Album art

Amazon's web player only renders the album art `<img>` when the tab is in the foreground (bandwidth optimization — they check more than just `document.hidden`, so spoofing visibility didn't help). To get reliable album art regardless of tab focus, the bridge queries the [iTunes Search API](https://performance-partners.apple.com/search-api) by `title + artist` and uses the returned `artworkUrl100`, upgraded to 600×600.

### Progress bar

Discord renders a Spotify-style progress bar only when:
- Activity `type` is `LISTENING` (2)
- Both `timestamps.start` and `timestamps.end` are set (in **milliseconds**, not seconds)

The `discord-rpc` library's `setActivity()` wrapper drops the `type` field and divides timestamps. We bypass it by calling `rpc.request("SET_ACTIVITY", ...)` directly with the raw payload.

### Multi-artist composite

Discord's `small_image` field accepts URLs but caps them at **300 characters**. A raw Cloudinary composite URL with two base64-encoded source URLs is ~380. We shorten via TinyURL (fallback: is.gd) and cache aggressively per artist pair.

The Cloudinary transformation chain:
1. Base = artist 1 photo, 500×500 face-aware fill
2. Overlay = artist 2 photo, same crop, then cropped to its right half (250×500)
3. `fl_layer_apply,g_east` stamps the right-half overlay onto the right side of the base

Result: artist 1 on the left, artist 2 on the right, smushed into a 500×500 square.

### Compact view trick

Discord's member list shows the activity's `name` field, which normally defaults to the application name ("Amazon Music"). Spotify gets a special carve-out where it shows the artist in compact view but "Listening to Spotify" in expanded — we can't replicate that, but we *can* set the activity's `name` to `"{artist} on Amazon Music"` so:
- Expanded: "Listening to {artist} on Amazon Music"
- Compact: "🎵 {artist} on Amazon M…" (Discord truncates with ellipsis)

### Background tab handling

When the Amazon Music tab is hidden, Amazon stops updating the DOM `<img>` for album art (but keeps title/artist text updated). The iTunes fallback fully sidesteps this — we no longer scrape `albumArt` from the DOM at all.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Nothing in Discord at all | Make sure the Discord *desktop* app is running. Browser Discord doesn't support RPC. Then check `tail /tmp/amazondiscordrpc.err`. |
| `connection closed` errors loop | Discord wasn't running when the bridge started. The bridge will auto-retry, but if it's stuck, run `launchctl unload ~/Library/LaunchAgents/com.amazondiscordrpc.plist && launchctl load ~/Library/LaunchAgents/com.amazondiscordrpc.plist`. |
| Activity shows but no album art | iTunes might not have the track (rare). For local-only or very obscure tracks, no fallback available. |
| Activity shows but no artist photo | Spotify creds missing in `.env`, or the artist isn't on Spotify, or the lookup got the wrong match. |
| Multi-artist composite shows just one face | Cloudinary cloud name missing, or "Fetched URL" is in *Restricted image types*, or both URL shorteners are down. |
| Extension says "Could not establish connection" | Bridge isn't running. Check `launchctl list \| grep amazondiscordrpc`. |
| RPC disappears completely | Some field is failing Discord's validation. Check `tail /tmp/amazondiscordrpc.err` for `setActivity error`. |

## Project layout

```
.
├── bridge/                     # Node.js bridge (runs as macOS LaunchAgent)
│   ├── index.js                # WebSocket server + Discord IPC + API integrations
│   ├── install.sh              # one-shot install: npm + LaunchAgent
│   ├── com.amazondiscordrpc.plist  # LaunchAgent template
│   ├── .env.example            # copy to .env and fill in
│   └── package.json
│
└── extension/                  # Chrome MV3 extension
    ├── manifest.json
    ├── content.js              # scrapes the Amazon Music DOM
    ├── background.js           # service worker — forwards messages to offscreen
    ├── offscreen.js            # holds the WebSocket (offscreen documents persist)
    └── offscreen.html
```

## Tech stack

- **Bridge**: Node.js, `discord-rpc` (IPC client), `ws` (WebSocket server), `dotenv`
- **Extension**: Chrome MV3, vanilla JS
- **APIs**: iTunes Search (album art), Spotify Web API client_credentials (artist photos), Cloudinary fetch (image composition), TinyURL/is.gd (URL shortening)
- **Process management**: launchd (macOS)

## License

MIT — do whatever you want with it.
