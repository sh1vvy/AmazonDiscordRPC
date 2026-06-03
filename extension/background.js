// Service worker — wakes on content script messages, forwards to offscreen document

async function ensureOffscreen() {
  const existing = await chrome.offscreen.hasDocument();
  if (!existing) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["WORKERS"],
      justification: "Maintains WebSocket connection to Discord RPC bridge",
    });
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  // Ignore messages not from a content script tab, or messages meant for offscreen
  if (!sender.tab || msg._target === "offscreen") return;

  ensureOffscreen().then(() => {
    chrome.runtime.sendMessage({ ...msg, _target: "offscreen" });
  });
});

// Create offscreen document on startup
ensureOffscreen();
