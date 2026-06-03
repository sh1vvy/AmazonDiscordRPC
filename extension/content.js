// Scrapes the Amazon Music player bar and sends track updates via chrome.runtime
// (bypasses Amazon Music's CSP — chrome.runtime is internal Chrome IPC, not a network request)

console.log("[AmazonRPC] content script loaded");

function sendToRPC(payload) {
  console.log("[AmazonRPC] sending:", payload);
  chrome.runtime.sendMessage(payload).catch((e) =>
    console.warn("[AmazonRPC] sendMessage failed:", e)
  );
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

  return {
    type: "track",
    title: titleEl.textContent.trim(),
    artist: artistEl?.textContent.trim() || "",
    paused: isPaused,
    elapsed,
    duration,
  };
}

function sendUpdate() {
  forceScrubberVisible();
  const info = getTrackInfo();

  // Skip if nothing changed
  const payload = info ? JSON.stringify(info) : "null";
  if (payload === lastPayload) return;
  lastPayload = payload;

  sendToRPC(info || { type: "clear" });
}

// Poll every second — MutationObserver alone misses timestamp ticks
setInterval(sendUpdate, 1000);

// Also react immediately on DOM mutations (track changes)
const observer = new MutationObserver(sendUpdate);
observer.observe(document.body, { childList: true, subtree: true });

sendUpdate();
