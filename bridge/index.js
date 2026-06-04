const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { WebSocketServer } = require("ws");
const DiscordRPC = require("discord-rpc");

// ── Config ────────────────────────────────────────────────────────────────────
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const WS_PORT = 7474;
const RECONNECT_DELAY_MS = 5000;

if (!CLIENT_ID) {
  console.error("Missing DISCORD_CLIENT_ID in .env — see .env.example");
  process.exit(1);
}
if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) {
  console.warn(
    "[Spotify] credentials missing — artist photo lookup disabled (set in .env)"
  );
}

// ── Spotify artist photo lookup ───────────────────────────────────────────────
// Used as the small image overlay on the activity. Uses client_credentials
// auth (server-to-server, no user login). Tokens last 1 hour.
let spotifyToken = null; // { access_token, expires_at }

async function getSpotifyToken() {
  if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET) return null;
  if (spotifyToken && Date.now() < spotifyToken.expires_at - 60_000) {
    return spotifyToken.access_token;
  }
  const auth = Buffer.from(
    `${SPOTIFY_CLIENT_ID}:${SPOTIFY_CLIENT_SECRET}`
  ).toString("base64");
  const res = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!res.ok) {
    console.error("[Spotify] token failed:", res.status, await res.text());
    spotifyToken = null;
    return null;
  }
  const data = await res.json();
  spotifyToken = {
    access_token: data.access_token,
    expires_at: Date.now() + data.expires_in * 1000,
  };
  return spotifyToken.access_token;
}

// "Tame Impala & JENNIE"             → ["Tame Impala", "JENNIE"]
// "Justin Bieber [feat. Nicki Minaj]" → ["Justin Bieber", "Nicki Minaj"]
// "Drake feat. Future, Lil Wayne"     → ["Drake", "Future", "Lil Wayne"]
function splitArtists(s) {
  if (!s) return [];
  // Normalize bracketed/parenthesized feat sections to a plain "&" join
  const normalized = s
    .replace(/\s*[\[\(]\s*(?:feat\.?|ft\.?|with)\s*/gi, " & ")
    .replace(/[\]\)]/g, "");
  return normalized
    .split(/\s*(?:&|feat\.|ft\.|·|,|\s+x\s+)\s*/i)
    .map((x) => x.trim())
    .filter(Boolean);
}

const artistPhotoCache = new Map(); // exact artist name → URL or null

async function getArtistPhotoExact(artist) {
  if (!artist) return null;
  if (artistPhotoCache.has(artist)) return artistPhotoCache.get(artist);

  const token = await getSpotifyToken();
  if (!token) return null;

  try {
    const q = encodeURIComponent(artist);
    const res = await fetch(
      `https://api.spotify.com/v1/search?q=${q}&type=artist&limit=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      console.error("[Spotify] search failed:", res.status);
      artistPhotoCache.set(artist, null);
      return null;
    }
    const data = await res.json();
    const images = data.artists?.items?.[0]?.images || [];
    // Spotify returns sizes ~640, ~320, ~160. Pick the medium one — Discord
    // crops the small image into a tiny circle so we don't need full res.
    const photo =
      images.find((img) => img.width >= 300 && img.width <= 640)?.url ||
      images[0]?.url ||
      null;
    artistPhotoCache.set(artist, photo);
    if (photo) console.log("[Spotify] artist photo for", artist);
    return photo;
  } catch (e) {
    console.error("[Spotify] error:", e.message);
    return null;
  }
}

// Look up a track's Spotify ID by title+artist — used to build a song.link
// URL where the listener picks their own streaming platform.
const trackIdCache = new Map(); // "title|artist" → Spotify track ID or null

async function getSpotifyTrackId(title, artist) {
  if (!title || !artist) return null;
  const key = `${title}|${artist}`;
  if (trackIdCache.has(key)) return trackIdCache.get(key);

  const token = await getSpotifyToken();
  if (!token) return null;

  try {
    // Spotify's search supports field qualifiers — track:"X" artist:"Y" is
    // far more precise than a generic query.
    const q = encodeURIComponent(
      `track:"${title}" artist:"${splitArtists(artist)[0] || artist}"`
    );
    const res = await fetch(
      `https://api.spotify.com/v1/search?q=${q}&type=track&limit=1`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!res.ok) {
      trackIdCache.set(key, null);
      return null;
    }
    const data = await res.json();
    const id = data.tracks?.items?.[0]?.id || null;
    trackIdCache.set(key, id);
    if (id) console.log("[Spotify] track id for", title, "→", id);
    return id;
  } catch (e) {
    console.error("[Spotify] track search error:", e.message);
    return null;
  }
}

// Shorten a URL — Discord caps small_image at 300 chars but our Cloudinary
// composite URL is ~380. Tries TinyURL first, falls back to is.gd. Cache
// aggressively — each pair shortens once.
const shortenCache = new Map();

async function tryShorten(endpoint, longUrl) {
  const res = await fetch(endpoint, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const short = (await res.text()).trim();
  if (!/^https?:\/\//.test(short)) {
    throw new Error(`bad response: ${short.slice(0, 80)}`);
  }
  return short;
}

async function shortenUrl(longUrl) {
  if (shortenCache.has(longUrl)) return shortenCache.get(longUrl);

  const services = [
    `https://tinyurl.com/api-create.php?url=${encodeURIComponent(longUrl)}`,
    `https://is.gd/create.php?format=simple&url=${encodeURIComponent(longUrl)}`,
  ];

  for (const endpoint of services) {
    try {
      const short = await tryShorten(endpoint, longUrl);
      shortenCache.set(longUrl, short);
      return short;
    } catch (e) {
      console.error(
        "[shorten] failed via",
        new URL(endpoint).hostname,
        "—",
        e.message
      );
    }
  }
  return null;
}

// Build a Cloudinary "fetch" URL that composites two artist photos side-by-side
// (each cropped face-aware, smushed into a 500×500 square). Discord crops it
// further into a tiny circle for the small image overlay.
const compositeCache = new Map(); // "url1|url2" → short URL
async function buildCompositeUrl(url1, url2) {
  if (!CLOUDINARY_CLOUD_NAME) return null;
  const key = `${url1}|${url2}`;
  if (compositeCache.has(key)) return compositeCache.get(key);

  const b64 = (s) => Buffer.from(s).toString("base64url");
  const transforms = [
    "w_500,h_500,c_fill,g_face",                  // base (artist 1): square, face-aware
    `l_fetch:${b64(url2)}`,                       // overlay: artist 2
    "w_500,h_500,c_fill,g_face",                  // overlay sized like base
    "c_crop,w_250,h_500,g_east",                  // crop overlay to its right half
    "fl_layer_apply,g_east",                      // stamp it onto the right side of base
  ].join("/");
  const longUrl = `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/image/fetch/${transforms}/${encodeURIComponent(url1)}`;

  const shortUrl = await shortenUrl(longUrl);
  if (shortUrl) console.log("[composite] built:", shortUrl);
  compositeCache.set(key, shortUrl);
  return shortUrl;
}

// Resolve the right small-image URL for whatever artist string we got:
// single artist → their Spotify photo; multi-artist → side-by-side composite.
async function getArtistImage(artistRaw) {
  const artists = splitArtists(artistRaw);
  if (artists.length === 0) return null;
  if (artists.length === 1) return await getArtistPhotoExact(artists[0]);

  const [photo1, photo2] = await Promise.all([
    getArtistPhotoExact(artists[0]),
    getArtistPhotoExact(artists[1]),
  ]);
  if (photo1 && photo2) {
    const composite = await buildCompositeUrl(photo1, photo2);
    if (composite) return composite;
  }
  // Fallback if Cloudinary isn't configured or one photo is missing
  return photo1 || photo2 || null;
}

// ── iTunes album art fallback ─────────────────────────────────────────────────
// Amazon Music doesn't render the album art <img> when its tab is hidden, so
// we fall back to iTunes Search by title+artist. Cache to avoid re-querying.
const itunesCache = new Map(); // "title|artist" → URL or null

async function getITunesArt(title, artist) {
  const key = `${title}|${artist}`;
  if (itunesCache.has(key)) return itunesCache.get(key);

  try {
    const query = encodeURIComponent(`${title} ${artist}`.trim());
    const res = await fetch(
      `https://itunes.apple.com/search?term=${query}&entity=song&limit=1`
    );
    if (!res.ok) {
      itunesCache.set(key, null);
      return null;
    }
    const data = await res.json();
    // iTunes returns 100x100 — swap for 600x600 (works on every artwork URL)
    const art =
      data.results?.[0]?.artworkUrl100?.replace(
        /\/\d+x\d+([a-z]*)\.(jpg|png)$/,
        "/600x600$1.$2"
      ) || null;
    itunesCache.set(key, art);
    if (art) console.log("[iTunes] art for", title, "→", art.slice(-50));
    return art;
  } catch (e) {
    console.error("[iTunes] error:", e.message);
    return null;
  }
}

// ── Discord RPC ───────────────────────────────────────────────────────────────
DiscordRPC.register(CLIENT_ID);

let rpc = null;
let rpcReady = false;
let pendingActivity = null;

function connectRPC() {
  // Build a fresh client on each attempt — once the discord-rpc transport has
  // failed (e.g. bridge started before Discord at boot), the same instance
  // can't recover. A new instance reliably reconnects.
  if (rpc) {
    try { rpc.destroy(); } catch {}
  }

  rpc = new DiscordRPC.Client({ transport: "ipc" });

  rpc.on("ready", () => {
    rpcReady = true;
    console.log("[RPC] connected as", rpc.user.username);
    if (pendingActivity) {
      setActivity(pendingActivity);
      pendingActivity = null;
    }
  });

  rpc.on("disconnected", () => {
    rpcReady = false;
    console.warn("[RPC] disconnected, reconnecting…");
    setTimeout(connectRPC, RECONNECT_DELAY_MS);
  });

  rpc.login({ clientId: CLIENT_ID }).catch((err) => {
    rpcReady = false;
    console.error("[RPC] login failed, retrying in 5s:", err.message);
    setTimeout(connectRPC, RECONNECT_DELAY_MS);
  });
}

// Activity types: 0=PLAYING, 1=STREAMING, 2=LISTENING, 3=WATCHING, 5=COMPETING
const ACTIVITY_LISTENING = 2;

async function setActivity(track) {
  if (!rpcReady) {
    pendingActivity = track;
    return;
  }

  if (!track || !track.title || track.paused) {
    rpc.clearActivity().catch(() => {});
    return;
  }

  // Fetch album art (iTunes), artist image (Spotify, possibly composited), and
  // a Spotify track ID (for the song.link click-through) — all in parallel.
  const [albumArt, artistPhoto, spotifyTrackId] = await Promise.all([
    track.title && track.artist
      ? getITunesArt(track.title, track.artist)
      : null,
    getArtistImage(track.artist),
    getSpotifyTrackId(track.title, track.artist),
  ]);

  // Click-through URLs. Large image → song.link page that lets the viewer
  // pick their own streaming service (Spotify, Apple, YT Music, Amazon, …).
  // Falls back to an Amazon Music search if we couldn't find the track on
  // Spotify. Small image → Amazon Music artist search (no universal artist
  // equivalent to song.link).
  const albumUrl = spotifyTrackId
    ? `https://song.link/s/${spotifyTrackId}`
    : track.title
    ? `https://music.amazon.com/search/${encodeURIComponent(
        `${track.title} ${track.artist || ""}`.trim()
      )}`
    : undefined;
  const artistUrl = track.artist
    ? `https://music.amazon.com/search/${encodeURIComponent(
        splitArtists(track.artist)[0] || track.artist
      )}`
    : undefined;

  const activity = {
    name: "Amazon Music",
    type: ACTIVITY_LISTENING,
    // status_display_type controls which field Discord shows in the compact
    // member-list view. 1 = STATE (artist). This gives us "🎵 Artist" compact
    // while keeping the clean "Listening to Amazon Music" header in the
    // expanded profile popout — the trick Music Presence figured out for
    // Apple Music, that's NOT actually Spotify-exclusive.
    status_display_type: 1,
    details: track.title,
    state: track.artist,
    assets: {
      large_image: albumArt || undefined,
      large_text: track.album || undefined,
      large_url: albumUrl,
      // Artist photo from Spotify; falls back to the Amazon Music logo asset.
      small_image: artistPhoto || "amazon_music",
      small_text: track.artist || "Amazon Music",
      small_url: artistUrl,
    },
    // Button only when we have a real song.link URL (skipped on the Amazon
    // search fallback). Discord allows up to 2 — we only ever want this one.
    buttons: spotifyTrackId
      ? [{ label: "Listen on song.link", url: albumUrl }]
      : undefined,
    instance: false,
  };

  // Discord wants timestamps in milliseconds. With both start AND end set, the
  // LISTENING activity type renders a Spotify-style progress bar.
  if (track.elapsed != null && track.duration != null) {
    const now = Date.now();
    activity.timestamps = {
      start: now - track.elapsed * 1000,
      end: now + (track.duration - track.elapsed) * 1000,
    };
  }

  // Bypass discord-rpc's restrictive setActivity wrapper — it drops `type` and
  // forces seconds for timestamps. Send the raw IPC command instead.
  rpc
    .request("SET_ACTIVITY", { pid: process.pid, activity })
    .catch((err) => console.error("[RPC] setActivity error:", err.message));
}

// ── WebSocket server (extension connects here) ────────────────────────────────
const wss = new WebSocketServer({ port: WS_PORT, host: "127.0.0.1" });

wss.on("listening", () => {
  console.log(`[WS] listening on ws://127.0.0.1:${WS_PORT}`);
});

wss.on("connection", (ws) => {
  console.log("[WS] extension connected");

  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "track") {
        console.log("[WS] track update:", msg.title, "–", msg.artist);
        setActivity(msg);
      } else if (msg.type === "clear") {
        console.log("[WS] clearing activity");
        setActivity(null);
      }
    } catch (e) {
      console.error("[WS] bad message:", e.message);
    }
  });

  ws.on("close", () => {
    console.log("[WS] extension disconnected, clearing activity");
    setActivity(null);
  });
});

// ── Start ─────────────────────────────────────────────────────────────────────
connectRPC();
