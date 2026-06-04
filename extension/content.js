// Scrapes the Amazon Music player bar and sends track updates via chrome.runtime
// (bypasses Amazon Music's CSP — chrome.runtime is internal Chrome IPC, not a network request)

// Unique id per content-script instance, used for leader election when the user
// has more than one Amazon Music tab open. Without this, both tabs race to
// write to the same WebSocket and the Discord status flickers between them.
const tabId = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const LEADER_STALE_MS = 5000;

console.log("[AmazonRPC] content script loaded", tabId);

function sendToRPC(payload) {
  try {
    chrome.runtime.sendMessage(payload).catch((e) => {
      // "Extension context invalidated" fires harmlessly after extension
      // reloads on the old content script; the user just needs to refresh.
      if (!/context invalidated/i.test(e?.message ?? "")) {
        console.warn("[AmazonRPC] sendMessage failed:", e);
      }
    });
  } catch (e) {
    if (!/context invalidated/i.test(e?.message ?? "")) throw e;
  }
}

// Returns true if this tab should be the one sending updates right now.
// Rules:
//  - If I'm currently playing → claim/maintain leadership (last playing tab wins).
//  - If I'm paused but I was the leader → keep it; my "paused" update tells the
//    bridge to clear, which is the right behavior when nothing else is playing.
//  - If I'm paused and another tab is leader → defer to them silently.
//  - If the existing leader hasn't checked in for LEADER_STALE_MS (tab closed),
//    the next caller is allowed to take over.
async function isLeader(currentlyPlaying) {
  const { activeTabId, leaderTs } = await chrome.storage.session.get([
    "activeTabId",
    "leaderTs",
  ]);
  const now = Date.now();
  const stale = !leaderTs || now - leaderTs > LEADER_STALE_MS;

  if (currentlyPlaying) {
    if (!activeTabId || activeTabId === tabId || stale) {
      await chrome.storage.session.set({ activeTabId: tabId, leaderTs: now });
      return true;
    }
    return false;
  }
  // paused
  if (activeTabId === tabId) {
    await chrome.storage.session.set({ leaderTs: now });
    return true;
  }
  return stale; // if nobody else is alive, fall back to letting us report
}

let lastPayload = null;

function parseTime(text) {
  if (!text) return null;
  const cleaned = text.trim().replace(/^-/, "");
  const parts = cleaned.split(":").map(Number);
  if (parts.some(isNaN)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

// The Scrubber_TimeElapsed/Remaining elements only exist in the DOM while the
// progress bar is hovered. Dispatching mouseenter ourselves makes them appear
// without requiring an actual cursor hover.
function forceScrubberVisible() {
  const bar = document.querySelector('[data-testid="ProgressBar_Container"]');
  if (!bar) return;
  ["mouseenter", "mouseover", "pointerenter"].forEach((type) =>
    bar.dispatchEvent(new MouseEvent(type, { bubbles: true }))
  );
}

function getTrackInfo() {
  const titleEl = document.querySelector('[data-testid="MiniPlayer_Title"]');
  const artistEl = document.querySelector('[data-testid="MiniPlayer_Subtitle"]');
  // The button testid switches between "MiniPlayer_Pause" (while playing) and
  // "MiniPlayer_Play" (while paused) — its presence tells us the state directly.
  const isPaused = !!document.querySelector(
    '[data-testid="IconButton,MiniPlayer_Play"]'
  );
  const elapsedEl = document.querySelector('[data-testid="Scrubber_TimeElapsed"]');
  const remainingEl = document.querySelector('[data-testid="Scrubber_TimeRemaining"]');

  if (!titleEl) return null;

  const elapsed = parseTime(elapsedEl?.textContent);
  const remaining = parseTime(remainingEl?.textContent);
  const duration =
    elapsed != null && remaining != null ? elapsed + remaining : null;

  // Amazon Music's mini player doesn't expose the currently-playing album.
  // The page header (PageHeaderMetadata_Headline) DOES show it — but only if
  // the user is on an album page. On artist/playlist/home pages that header
  // contains something else (artist name, playlist name, etc.) and using it
  // as an "album hint" gives nonsense matches. Gate the hint on the URL
  // containing /albums/ so we only send it when we know it's an album name.
  const onAlbumPage = /\/albums\//.test(window.location.pathname);
  const headerEl = document.querySelector(
    '[data-testid="PageHeaderMetadata_Headline"]'
  );
  const albumHint = onAlbumPage
    ? headerEl?.textContent?.trim() || null
    : null;

  return {
    type: "track",
    title: titleEl.textContent.trim(),
    artist: artistEl?.textContent.trim() || "",
    albumHint,
    paused: isPaused,
    elapsed,
    duration,
  };
}

async function sendUpdate() {
  // Detect dead extension context (user reloaded the extension while this old
  // content script is still ticking). Stop everything if so.
  if (!chrome.runtime?.id) {
    shutdown();
    return;
  }

  forceScrubberVisible();
  const info = getTrackInfo();

  // Leader election — only one tab talks to the bridge at a time.
  // currentlyPlaying = there's a track AND it's not paused.
  const currentlyPlaying = !!info && !info.paused;
  let leader;
  try {
    leader = await isLeader(currentlyPlaying);
  } catch (e) {
    if (/context invalidated/i.test(e?.message ?? "")) {
      shutdown();
      return;
    }
    throw e;
  }
  if (!leader) {
    // Reset our local dedup so that if we later become the leader, we don't
    // skip the first update thinking it's a duplicate.
    lastPayload = null;
    return;
  }

  // Skip if nothing changed
  const payload = info ? JSON.stringify(info) : "null";
  if (payload === lastPayload) return;
  lastPayload = payload;

  sendToRPC(info || { type: "clear" });
}

function shutdown() {
  clearInterval(pollHandle);
  observer?.disconnect();
}

// Poll every second — MutationObserver alone misses timestamp ticks.
// Held in module-scope vars so isLeader() can stop them if the extension
// context gets invalidated.
const pollHandle = setInterval(sendUpdate, 1000);
const observer = new MutationObserver(sendUpdate);
observer.observe(document.body, { childList: true, subtree: true });

sendUpdate();
