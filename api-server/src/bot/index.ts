import { Client, GatewayIntentBits, Partials } from "discord.js";
import { logger } from "../lib/logger";
import { handleMessage } from "./handler";
import { startTokenRestore } from "./db";
import { startAutoUpdate } from "./autoupdate";
import { persistDb } from "./commands/lua";

let client: Client | null = null;
let isShuttingDown = false;
let reconnectAttempts = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastHeartbeat = 0;

const RECONNECT_BASE_MS = 5_000;
const RECONNECT_MAX_MS  = 5 * 60_000;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS  = 90_000;

function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  logger.info({ signal }, "Graceful shutdown: menyimpan data...");
  stopHeartbeat();
  try {
    persistDb();
    logger.info("userDb berhasil di-persist sebelum exit.");
  } catch (e) {
    logger.error({ e }, "Gagal persist userDb saat shutdown");
  }
  client?.destroy();
  process.exit(0);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT",  () => gracefulShutdown("SIGINT"));

process.on("unhandledRejection", (err) => {
  logger.error({ err }, "Unhandled promise rejection");
});

function getReconnectDelay(): number {
  const jitter = Math.random() * 2000;
  const delay  = Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS);
  return delay + jitter;
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  lastHeartbeat = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!client || isShuttingDown) return;

    if (client.ws.ping >= 0) {
      lastHeartbeat = Date.now();
    }

    const elapsed = Date.now() - lastHeartbeat;
    if (elapsed > HEARTBEAT_TIMEOUT_MS) {
      logger.warn(
        { elapsed, ping: client.ws.ping },
        "Keepalive: heartbeat timeout — forcing reconnect"
      );
      scheduleReconnect("heartbeat_timeout");
    } else {
      logger.debug({ ping: client.ws.ping, elapsed }, "Keepalive: heartbeat ok");
    }
  }, HEARTBEAT_INTERVAL_MS);
}

function destroyClient() {
  stopHeartbeat();
  if (client) {
    try { client.destroy(); } catch (_) {}
    client = null;
  }
}

function scheduleReconnect(reason: string) {
  if (isShuttingDown) return;
  destroyClient();
  reconnectAttempts += 1;
  const delay = getReconnectDelay();
  logger.info(
    { reason, attempt: reconnectAttempts, delayMs: Math.round(delay) },
    "Keepalive: scheduling reconnect..."
  );
  setTimeout(() => {
    if (!isShuttingDown) connectBot();
  }, delay);
}

function connectBot() {
  const token = process.env["DISCORD_BOT_TOKEN"];
  if (!token) {
    logger.error("DISCORD_BOT_TOKEN is not set — keepalive disabled");
    return;
  }

  logger.info({ attempt: reconnectAttempts }, "Keepalive: connecting to Discord...");

  client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.GuildMembers,
    ],
    partials: [Partials.Channel, Partials.Message],
  });

  client.once("clientReady", (c) => {
    reconnectAttempts = 0;
    lastHeartbeat = Date.now();
    logger.info({ tag: c.user.tag }, "Keepalive: Discord bot is online");
    startTokenRestore();
    startAutoUpdate(c);
    startHeartbeat();
  });

  client.on("messageCreate", handleMessage);

  client.on("error", (err) => {
    logger.error({ err }, "Keepalive: Discord client error");
    scheduleReconnect("client_error");
  });

  client.on("warn", (info) => {
    logger.warn({ info }, "Discord client warning");
  });

  client.on("shardDisconnect", (closeEvent, shardId) => {
    if (isShuttingDown) return;
    logger.warn({ code: closeEvent.code, shardId }, "Keepalive: shard disconnected");
    scheduleReconnect("shard_disconnect");
  });

  client.on("shardReconnecting", (shardId) => {
    logger.info({ shardId }, "Keepalive: shard reconnecting (discord.js built-in)...");
  });

  client.on("shardResume", (shardId, replayedEvents) => {
    reconnectAttempts = 0;
    lastHeartbeat = Date.now();
    logger.info({ shardId, replayedEvents }, "Keepalive: shard resumed");
    startHeartbeat();
  });

  client.login(token).catch((err) => {
    logger.error({ err }, "Keepalive: login failed");
    scheduleReconnect("login_failed");
  });
}

export function startBot() {
  const token = process.env["DISCORD_BOT_TOKEN"];
  if (!token) {
    logger.error("DISCORD_BOT_TOKEN is not set — bot will not start");
    return;
  }

  const isProd = process.env["NODE_ENV"] === "production";
  const forceEnable = process.env["BOT_ENABLED"] === "true" || process.env["BOT_ENABLED"] === "TRUE";
  if (!isProd && !forceEnable) {
    logger.info("Skipping bot startup in development — set BOT_ENABLED=true to enable locally");
    return;
  }

  connectBot();
}

export function getClient() {
  return client;
}
