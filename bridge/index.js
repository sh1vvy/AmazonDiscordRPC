const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const { WebSocketServer } = require("ws");
const DiscordRPC = require("discord-rpc");

// ── Config ────────────────────────────────────────────────────────────────────
const CLIENT_ID = process.env.DISCORD_CLIENT_ID;
const SPOTIFY_CLIENT_ID = process.env.SPOTIFY_CLIENT_ID;
const SPOTIFY_CLIENT_SECRET = process.env.SPOTIFY_CLIENT_SECRET;
const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME;
const CLOUDINARY_UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET;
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

// ── iTunes lookup ─────────────────────────────────────────────────────────────
// Cache the FULL track record (album art + canonical Apple album ID). The album
// ID lets the motion-artwork lookup target the exact album the song belongs to
// rather than guessing from search results — fixes the case where a song
// exists on multiple albums (single, deluxe, tour edition, "(Taylor's Version)"
// re-recordings, etc.).
//
// When the content script provides an `albumHint` (the visible page header on
// Amazon Music when the user is on an album page), we use it to disambiguate
// among iTunes search results — pick the one whose collectionName best
// matches the hint. Cache key includes the hint so a song listened to on the
// original album AND later on the deluxe edition will resolve separately.
const itunesCache = new Map();

function normalize(s) {
  return (s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

async function getITunesData(title, artist, albumHint = null) {
  const key = `${title}|${artist}|${albumHint || ""}`;
  if (itunesCache.has(key)) return itunesCache.get(key);

  try {
    const query = encodeURIComponent(`${title} ${artist}`.trim());
    // Pull more candidates than 1 so we can disambiguate when the song exists
    // on multiple albums.
    const limit = albumHint ? 25 : 1;
    const res = await fetch(
      `https://itunes.apple.com/search?term=${query}&entity=song&limit=${limit}`
    );
    if (!res.ok) {
      itunesCache.set(key, null);
      return null;
    }
    const data = await res.json();
    const results = data.results || [];
    if (results.length === 0) {
      itunesCache.set(key, null);
      return null;
    }

    // Pick the best result. With an album hint, prefer an exact normalized
    // match on collectionName, then a substring match, then fall back to first.
    let picked = results[0];
    if (albumHint && results.length > 1) {
      const hintNorm = normalize(albumHint);
      const exact = results.find(
        (r) => normalize(r.collectionName) === hintNorm
      );
      const partial =
        exact ||
        results.find((r) => normalize(r.collectionName).includes(hintNorm)) ||
        results.find((r) => hintNorm.includes(normalize(r.collectionName)));
      if (partial) {
        picked = partial;
        console.log(
          `[iTunes] album-hint match: "${albumHint}" → "${picked.collectionName}"`
        );
      }
    }

    const art =
      picked.artworkUrl100?.replace(
        /\/\d+x\d+([a-z]*)\.(jpg|png)$/,
        "/600x600$1.$2"
      ) || null;
    const value = { art, collectionId: picked.collectionId };
    itunesCache.set(key, value);
    if (art) console.log("[iTunes] art for", title, "→", art.slice(-50));
    return value;
  } catch (e) {
    console.error("[iTunes] error:", e.message);
    return null;
  }
}

async function getITunesArt(title, artist, albumHint) {
  return (await getITunesData(title, artist, albumHint))?.art || null;
}

// ── Apple Music motion artwork ────────────────────────────────────────────────
// A small but growing fraction of albums (Lover, Midnights, etc.) have motion
// artwork — short looping videos served as HLS. We scrape the anonymous Music
// Kit token from music.apple.com, query the catalog API for the album's
// editorialVideo, and pipe the HLS URL through Cloudinary's upload API (with
// an eager transformation to animated WebP) so Discord can render it.

const APPLE_TOKEN_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
let appleToken = null; // { token, expires_at }

async function getAppleMusicToken() {
  if (appleToken && Date.now() < appleToken.expires_at) {
    return appleToken.token;
  }
  try {
    // The token is embedded in the main JS bundle on music.apple.com. We pull
    // the bundle path from the landing page, then scrape the JWT out of it.
    const ua =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36";
    const pageRes = await fetch("https://music.apple.com/us/new", {
      headers: { "User-Agent": ua },
    });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();
    const jsPath = html.match(/src="(\/assets\/index[^"]+\.js)"/)?.[1];
    if (!jsPath) return null;

    const jsRes = await fetch(`https://music.apple.com${jsPath}`, {
      headers: { "User-Agent": ua },
    });
    if (!jsRes.ok) return null;
    const jsContent = await jsRes.text();
    // Apple's web player JWT pattern: header always starts with eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6IldlYlBsYXlLaWQifQ
    const token = jsContent.match(
      /eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCIsImtpZCI6IldlYlBsYXlLaWQifQ\.[A-Za-z0-9_=-]+\.[A-Za-z0-9_=-]+/
    )?.[0];
    if (!token) {
      console.error("[Apple] couldn't find token in JS bundle");
      return null;
    }

    appleToken = { token, expires_at: Date.now() + APPLE_TOKEN_TTL_MS };
    console.log("[Apple] token refreshed");
    return token;
  } catch (e) {
    console.error("[Apple] token fetch error:", e.message);
    return null;
  }
}

// Returns the .m3u8 HLS URL for a song's album motion artwork, or null.
// Cache the promise (not the value) so concurrent setActivity polls don't each
// fire a duplicate Apple search.
const motionHlsCache = new Map();
function getMotionArtworkHls(title, artist, albumHint) {
  if (!title || !artist) return null;
  const key = `${title}|${artist}|${albumHint || ""}`;
  if (motionHlsCache.has(key)) return motionHlsCache.get(key);

  const promise = (async () => {
    // The album the song actually belongs to comes from iTunes (canonical
    // source — same ID system as Apple Music). Searching Apple Music's own
    // catalog returned multiple albums (singles, EPs, live editions, etc.)
    // and we'd sometimes pick the wrong one's motion artwork; iTunes
    // resolves to the song's primary album in one shot.
    const itunes = await getITunesData(title, artist, albumHint);
    if (!itunes?.collectionId) return null;

    const token = await getAppleMusicToken();
    if (!token) return null;

    try {
      const albumRes = await fetch(
        `https://amp-api.music.apple.com/v1/catalog/us/albums/${itunes.collectionId}?extend=editorialVideo`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: "https://music.apple.com",
          },
        }
      );
      if (!albumRes.ok) return null;
      const albumData = await albumRes.json();
      const album = albumData.data?.[0];
      const ev = album?.attributes?.editorialVideo;
      const url =
        ev?.motionDetailSquare?.video ||
        ev?.motionSquareVideo1x1?.video ||
        ev?.motionDetailTall?.video ||
        null;
      if (url) {
        console.log(
          `[Apple] motion artwork found for ${title} (album: ${album.attributes.name})`
        );
      }
      return url;
    } catch (e) {
      console.error("[Apple] motion lookup error:", e.message);
      return null;
    }
  })();

  motionHlsCache.set(key, promise);
  return promise;
}

// Apple's motion artwork HLS playlists actually point to a single underlying
// MP4 file — each "segment" is just a byte-range within it (CMAF / fMP4
// streaming). We parse the playlists to find that one MP4 URL, then hand it
// straight to Cloudinary for direct upload. No ffmpeg / yt-dlp / re-encoding
// needed — and no fighting ffmpeg's TLS handshake with Apple's CDN.
async function findUnderlyingMp4(masterHlsUrl) {
  const ua = "Mozilla/5.0";

  const masterRes = await fetch(masterHlsUrl, { headers: { "User-Agent": ua } });
  if (!masterRes.ok) return null;
  const master = await masterRes.text();

  // Pick the smallest variant ≥ 360px (low-res is plenty for Discord's tiny
  // album-art slot, saves bandwidth + Cloudinary credits).
  const lines = master.split("\n");
  let variantUrl = null;
  let bestWidth = Infinity;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("#EXT-X-STREAM-INF:")) continue;
    const widthMatch = lines[i].match(/RESOLUTION=(\d+)x/);
    const width = widthMatch ? parseInt(widthMatch[1], 10) : 0;
    if (width < 360 || width >= bestWidth) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const v = lines[j].trim();
      if (v && !v.startsWith("#")) {
        variantUrl = new URL(v, masterHlsUrl).toString();
        bestWidth = width;
        break;
      }
    }
  }
  if (!variantUrl) return null;

  // The EXT-X-MAP URI in the variant playlist is the underlying MP4 filename
  // (relative to the variant URL).
  const variantRes = await fetch(variantUrl, { headers: { "User-Agent": ua } });
  if (!variantRes.ok) return null;
  const variant = await variantRes.text();
  const mapMatch = variant.match(/#EXT-X-MAP:URI="([^"]+)"/);
  if (!mapMatch) return null;

  return new URL(mapMatch[1], variantUrl).toString();
}

// Upload Apple's motion artwork MP4 to Cloudinary (fetched via URL — Cloudinary
// downloads it server-side and stores it), then build an on-demand animated
// WebP delivery URL using the resulting public_id.
//
// We cache the *promise* (not the resolved value) so concurrent callers don't
// each fire a separate upload — setActivity gets called every second from the
// poll loop, and without this we'd upload the same MP4 4–5 times in a row.
const motionWebpCache = new Map();
function transcodeMotionToWebp(hlsUrl) {
  if (!CLOUDINARY_UPLOAD_PRESET || !CLOUDINARY_CLOUD_NAME) return null;
  if (motionWebpCache.has(hlsUrl)) return motionWebpCache.get(hlsUrl);

  const promise = (async () => {
    try {
      const mp4Url = await findUnderlyingMp4(hlsUrl);
      if (!mp4Url) return null;

      const body = new URLSearchParams({
        file: mp4Url,
        upload_preset: CLOUDINARY_UPLOAD_PRESET,
      });
      const res = await fetch(
        `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/video/upload`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body,
        }
      );
      if (!res.ok) {
        console.error(
          "[Cloudinary] motion upload failed:",
          res.status,
          (await res.text()).slice(0, 200)
        );
        return null;
      }

      const data = await res.json();
      const publicId = data.public_id;
      if (!publicId) return null;

      // Output: animated GIF, full duration, source-rate frame sampling.
      //   - f_webp + fl_animated on a video source produces a static WebP
      //     (verified empirically), so GIF is the only animated path here.
      //   - e_loop adds the NETSCAPE 2.0 application extension — without it
      //     the GIF plays once and freezes on the last frame.
      //   - fps_24 matches Apple's motion artwork source (23.976 fps). The
      //     correct flag is `fps_X`, NOT `vs_X` — vs_ controls TOTAL frame
      //     count (so vs_15 gave us 15 frames over 15s = 1 fps, very choppy).
      //   - 200×200 keeps the file ~5 MB which is comfortably under Discord's
      //     image-proxy limit; Discord renders the album-art slot at ~100 px
      //     so this is already over-resolution.
      const webpUrl = `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/video/upload/f_gif,fl_animated,e_loop,fps_24,w_200,h_200,c_fill/${publicId}.gif`;
      console.log("[Cloudinary] motion transcoded:", publicId);
      return webpUrl;
    } catch (e) {
      console.error("[Cloudinary] motion error:", e.message);
      return null;
    }
  })();

  motionWebpCache.set(hlsUrl, promise);
  return promise;
}

async function getMotionArtwork(title, artist, albumHint) {
  const hls = await getMotionArtworkHls(title, artist, albumHint);
  if (!hls) return null;
  return transcodeMotionToWebp(hls);
}

// When we know the album (the user is on Amazon Music's album page and we got
// a hint), look up the album record ONCE on iTunes — every song from that
// album then shares the same static + motion artwork. Without this, each
// song's title+artist re-queries iTunes and can land on a different album
// (single, remix, tribute, etc.) causing the cover to keep changing mid-album.
//
// Keyed by `${artist}|${albumHint}` so re-plays are instant; promise-cached
// so concurrent setActivity polls share one inflight request.
const albumCtxCache = new Map();
function getAlbumContext(artist, albumHint) {
  if (!artist || !albumHint) return Promise.resolve(null);
  const key = `${artist}|${albumHint}`;
  if (albumCtxCache.has(key)) return albumCtxCache.get(key);

  const promise = (async () => {
    try {
      const primary = splitArtists(artist)[0] || artist;
      const query = encodeURIComponent(`${albumHint} ${primary}`.trim());
      const res = await fetch(
        `https://itunes.apple.com/search?term=${query}&entity=album&limit=15`
      );
      if (!res.ok) return null;
      const data = await res.json();
      const results = data.results || [];
      if (results.length === 0) return null;

      const hintNorm = normalize(albumHint);
      const artistNorm = normalize(primary);

      // Filter to results actually by this artist first — kills the "Acoustic
      // Tribute to X" / cover-band garbage that iTunes loves to surface.
      const byArtist = results.filter((r) => {
        const a = normalize(r.artistName);
        return a === artistNorm || a.includes(artistNorm) || artistNorm.includes(a);
      });
      const pool = byArtist.length > 0 ? byArtist : results;

      const picked =
        pool.find((r) => normalize(r.collectionName) === hintNorm) ||
        pool.find((r) => normalize(r.collectionName).includes(hintNorm)) ||
        pool.find((r) => hintNorm.includes(normalize(r.collectionName))) ||
        pool[0];
      if (!picked) return null;

      const art =
        picked.artworkUrl100?.replace(
          /\/\d+x\d+([a-z]*)\.(jpg|png)$/,
          "/600x600$1.$2"
        ) || null;
      console.log(
        `[album] "${albumHint}" by ${primary} → "${picked.collectionName}" by ${picked.artistName}`
      );

      // Check Apple Music for motion artwork on the SAME album we just picked.
      let motionUrl = null;
      const token = await getAppleMusicToken();
      if (token && picked.collectionId) {
        try {
          const ar = await fetch(
            `https://amp-api.music.apple.com/v1/catalog/us/albums/${picked.collectionId}?extend=editorialVideo`,
            {
              headers: {
                Authorization: `Bearer ${token}`,
                Origin: "https://music.apple.com",
              },
            }
          );
          if (ar.ok) {
            const ad = await ar.json();
            const ev = ad.data?.[0]?.attributes?.editorialVideo;
            const hls =
              ev?.motionDetailSquare?.video ||
              ev?.motionSquareVideo1x1?.video ||
              ev?.motionDetailTall?.video ||
              null;
            if (hls) {
              console.log(
                `[Apple] motion artwork for album: ${picked.collectionName}`
              );
              motionUrl = await transcodeMotionToWebp(hls);
            }
          }
        } catch (e) {
          console.error("[Apple] album motion error:", e.message);
        }
      }

      return { art, motionUrl };
    } catch (e) {
      console.error("[album] lookup error:", e.message);
      return null;
    }
  })();

  albumCtxCache.set(key, promise);
  return promise;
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
  // Two paths for resolving the album artwork:
  //  (a) If the user is on an album page, Amazon gave us a hint. Do ONE
  //      album-level lookup and reuse for every song from that album — the
  //      cover stays consistent across the whole listen-through.
  //  (b) No hint (artist page, playlist, etc.) — fall back to per-song
  //      lookups via iTunes (best effort, may pick the "wrong" album version
  //      of a song that exists on multiple albums).
  const hint = track.albumHint || null;
  const [ctx, artistPhoto, spotifyTrackId, songStatic, songMotion] =
    await Promise.all([
      hint ? getAlbumContext(track.artist, hint) : null,
      getArtistImage(track.artist),
      getSpotifyTrackId(track.title, track.artist),
      !hint && track.title && track.artist
        ? getITunesArt(track.title, track.artist)
        : null,
      !hint && track.title && track.artist
        ? getMotionArtwork(track.title, track.artist)
        : null,
    ]);

  const albumStatic = ctx?.art || songStatic;
  const albumMotion = ctx?.motionUrl || songMotion;

  const albumArt = albumMotion || albumStatic;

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
