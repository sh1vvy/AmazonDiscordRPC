// Runs in the extension's offscreen document — not subject to Amazon Music's CSP
// Owns the WebSocket connection to the local bridge

const WS_URL = "ws://127.0.0.1:7474";
const RECONNECT_DELAY_MS = 3000;

let ws = null;
let reconnectTimer = null;
let pendingMessage = null;

function connect() {
  clearTimeout(reconnectTimer);
  ws = new WebSocket(WS_URL);

  ws.onopen = () => {
    console.log("[offscreen] bridge connected");
    if (pendingMessage) {
      ws.send(pendingMessage);
      pendingMessage = null;
    }
  };

  ws.onerror = () => {};

  ws.onclose = () => {
    ws = null;
    reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS);
  };
}

function send(payload) {
  const raw = JSON.stringify(payload);
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(raw);
  } else {
    pendingMessage = raw;
    if (!ws) connect();
  }
}

// Receive forwarded messages from the service worker
chrome.runtime.onMessage.addListener((msg) => {
  if (msg._target !== "offscreen") return;
  const { _target, ...payload } = msg;
  send(payload);
});

connect();
