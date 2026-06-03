const { WebSocketServer } = require("ws");
const DiscordRPC = require("discord-rpc");

// ── Config ────────────────────────────────────────────────────────────────────
const CLIENT_ID = "1511701683061784647";
const WS_PORT = 7474;
const RECONNECT_DELAY_MS = 5000;

// ── Discord RPC ───────────────────────────────────────────────────────────────
DiscordRPC.register(CLIENT_ID);
const rpc = new DiscordRPC.Client({ transport: "ipc" });

let rpcReady = false;
let pendingActivity = null;

function connectRPC() {
  rpc.login({ clientId: CLIENT_ID }).catch((err) => {
    console.error("[RPC] login failed, retrying in 5s:", err.message);
    setTimeout(connectRPC, RECONNECT_DELAY_MS);
  });
}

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

// Activity types: 0=PLAYING, 1=STREAMING, 2=LISTENING, 3=WATCHING, 5=COMPETING
const ACTIVITY_LISTENING = 2;

async function setActivity(track) {
  if (!rpcReady) {
    pendingActivity = track;
    return;
  }

  if (!track || !track.title) {
    rpc.clearActivity().catch(() => {});
    return;
  }

  const activity = {
    type: ACTIVITY_LISTENING,
    details: track.title,
    state: track.artist,
    assets: {
      large_image: track.albumArt || undefined,
      large_text: track.album || undefined,
    },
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
        console.log(
          "[WS] track update:",
          msg.title,
          "–",
          msg.artist,
          `(elapsed=${msg.elapsed}, duration=${msg.duration}, paused=${msg.paused})`
        );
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
