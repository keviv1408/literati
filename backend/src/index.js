require('dotenv').config();

const http = require('http');
const { guardUpgradeSocket } = require('./ws/socketRoute');
const { closeWithNotice } = require('./ws/closeWs');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { rateLimitHandler } = require('./middleware/rateLimitHandler');
const { observeHealthProxy } = require('./lib/healthProxyObservation');

const roomsRouter = require('./routes/rooms');
const voiceRouter = require('./routes/voice');
const { receiveDailyEvent, usageRouter } = require('./routes/voiceUsage');
const authRouter = require('./routes/auth');
const statsRouter = require('./routes/stats');
const rewardsRouter = require('./routes/rewards');
const tauntsRouter = require('./routes/taunts');
const safetyRouter = require('./routes/safety');
const moderationRouter = require('./routes/moderation');
const { startCleanupTimer, stopCleanupTimer } = require('./sessions/guestSessionStore');
const { attachRoomSocketServer, refreshOpenLobbies, ROOM_SOCKET_PATH } = require('./ws/roomSocketServer');
const { attachGameSocketServer, GAME_SOCKET_PATH } = require('./game/gameSocketServer');
const { probeGameWriter, probeGameSavePool, closeGameSavePool } = require('./game/gameSaveTransport');
const { markStaleGamesAbandoned } = require('./game/gameState');
const { getSupabaseClient } = require('./db/supabase');
const { sendDueAlert } = require('./safety/alerts');
const { cleanUpSafety } = require('./safety/records');
const { getGameCount } = require('./game/gameStore');
const { getBlockedRoomCount } = require('./rooms/roomBlocklist');

const app = express();
const PORT = process.env.PORT || 3012;

if (process.env.TRUST_PROXY_HOPS) {
  const trustedProxyValue = Number(process.env.TRUST_PROXY_HOPS);
  app.set(
    'trust proxy',
    Number.isFinite(trustedProxyValue)
      ? trustedProxyValue
      : process.env.TRUST_PROXY_HOPS
  );
} else if (process.env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}

// ── CORS (must be before helmet so preflight OPTIONS get headers) ─────────────
app.use(
  cors({
    origin: [
      process.env.FRONTEND_URL || 'http://localhost:3011',
      'http://localhost:3011',
      'https://localhost',
    ],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
  })
);

// ── Security middleware ────────────────────────────────────────────────────────
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  observeHealthProxy(req);
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

const HEALTH_DB_TIMEOUT_MS = 5_000;
const healthDbLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 12,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
  handler: rateLimitHandler('health-db', 'GET /health/db'),
});

function _shareHealthSample(probe) {
  let sample;
  let expiresAt = 0;
  return () => {
    if (!sample || Date.now() >= expiresAt) {
      expiresAt = Infinity;
      sample = probe().finally(() => { expiresAt = Date.now() + 5_000; });
    }
    return sample;
  };
}

const sampleDb = _shareHealthSample(async () => {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Supabase query timed out after ${HEALTH_DB_TIMEOUT_MS} ms`);
      controller.abort(error);
      reject(error);
    }, HEALTH_DB_TIMEOUT_MS);
  });
  try {
    const query = getSupabaseClient().from('rooms').select('id').limit(1).abortSignal(controller.signal);
    const { error } = await Promise.race([query, timeout]);
    if (error) throw error;
    return { status: 'ok', timestamp: new Date().toISOString() };
  } catch (err) {
    console.error('Health DB check failed:', err);
    return { status: 'error', timestamp: new Date().toISOString() };
  } finally {
    clearTimeout(timer);
  }
});

app.get('/health/db', healthDbLimiter, async (_req, res) => {
  const sample = await sampleDb();
  res.set('Cache-Control', 'no-store').status(sample.status === 'ok' ? 200 : 503).json(sample);
});

const sampleWriter = _shareHealthSample(async () => {
  try {
    return { status: 'ok', transport: await probeGameWriter(getSupabaseClient()) };
  } catch {
    return { status: 'error' };
  }
});

app.get('/health/game-writer/:transport(pool|https)', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const result = await sampleWriter();
  if (result.transport !== req.params.transport) return res.status(503).json({ status: 'error' });
  res.json(result);
});

// ── API routes ────────────────────────────────────────────────────────────────
// Daily delivers every player's events from shared addresses.
app.post('/api/voice/events', express.json({ limit: '10kb' }), receiveDailyEvent);

const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
  handler: rateLimitHandler('general', '/*'),
  skip: () => process.env.NODE_ENV === 'development',
});
app.use(generalLimiter);
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false }));

app.use('/api/auth', authRouter);
app.use('/api/stats', statsRouter);
app.use('/api/rewards', rewardsRouter);
app.use('/api/taunts', tauntsRouter);
app.use('/api/safety', safetyRouter);
app.use('/api/moderation', moderationRouter);
app.use('/api/rooms', roomsRouter);
app.use('/api/rooms', voiceRouter);
app.use('/api/voice', usageRouter);

// ── 404 catch-all ─────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Global error handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  // An unreadable body: the error can carry it raw, with a guest's recovery key inside.
  if (err.expose && err.status < 500) {
    console.error('Rejected request body:', err.type ?? err.code);
    return res.status(err.status).json({ error: err.type === 'entity.parse.failed' ? 'Invalid JSON' : 'Invalid request body' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

function attachPlayerSockets(server) {
  server.on('upgrade', guardUpgradeSocket);
  const game = attachGameSocketServer(server);
  const lobby = attachRoomSocketServer(server);
  server.on('upgrade', (req, socket) => {
    const path = (req.url || '').split('?', 1)[0];
    if (!GAME_SOCKET_PATH.test(path) && !ROOM_SOCKET_PATH.test(path)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });
  return { game, lobby };
}

// ── Start server ───────────────────────────────────────────────────────────────
if (require.main === module) {
  // Start the guest-session cleanup timer before accepting connections.
  startCleanupTimer();

  // Create a plain Node.js HTTP server so the WebSocket server can share
  // the same port via the 'upgrade' event.
  const httpServer = http.createServer(app);

  const { game, lobby } = attachPlayerSockets(httpServer);

  httpServer.listen(PORT, () => {
    console.log(`Literati backend listening on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
    console.log('Express trust proxy:', app.get('trust proxy'));
    console.log('WebSocket (ws) servers active on the same port');
    void probeGameSavePool();

    // AC 52: On startup, sweep any rooms left in 'in_progress' from a previous
    // server instance (crash / restart) and mark them 'abandoned' in Supabase.
    // Only rooms idle for ≥ 2 hours are touched — fresher rooms may have
    // players who are still in their 180-second reconnect window.
    const supabase = getSupabaseClient();
    markStaleGamesAbandoned(supabase)
      .catch((err) => {
        console.error('[startup] markStaleGamesAbandoned failed:', err.message);
      });
    void cleanUpSafety(supabase);
  });

  // ── Periodic sweep: mark stale games abandoned and log store sizes ────────
  // Runs every 30 minutes to catch any games that were missed by normal
  // end-of-game cleanup (e.g. server crash recovery, edge-case code paths).
  const SWEEP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
  const sweepTimer = setInterval(() => {
    const supabase = getSupabaseClient();
    refreshOpenLobbies().then(() => markStaleGamesAbandoned(supabase)).catch((err) => {
      console.error('[sweep] markStaleGamesAbandoned failed:', err.message);
    });
    void cleanUpSafety(supabase);

    // Log in-memory store sizes for observability / leak detection.
    console.log(
      `[sweep] In-memory store sizes — ` +
      `games: ${getGameCount()}, ` +
      `blocklist rooms: ${getBlockedRoomCount()}`
    );
  }, SWEEP_INTERVAL_MS);
  // Prevent the sweep timer from keeping Node alive during shutdown.
  sweepTimer.unref();

  // A report that came in too soon after an email is in the next one.
  const alertTimer = setInterval(() => void sendDueAlert(getSupabaseClient()), 5 * 60 * 1000);
  alertTimer.unref();

  // Graceful shutdown: stop the cleanup timer, drop every player and let open requests and saves finish.
  const shutdown = () => {
    console.log('Shutting down...');
    stopCleanupTimer();
    clearInterval(sweepTimer);
    clearInterval(alertTimer);
    httpServer.close(async () => {
      await closeGameSavePool();
      console.log('Server closed.');
      process.exit(0);
    });
    for (const sockets of [game, lobby]) {
      sockets.close();
      for (const ws of sockets.clients) {
        // A close handler can abandon a game or move a host, and a restart must leave both as they were.
        ws.removeAllListeners('close');
        closeWithNotice(ws, 1012, 'Server restarting');
        ws.terminate();
      }
    }
  };

  process.on('unhandledRejection', (reason) => {
    console.error('[server] Unhandled promise rejection:', reason);
  });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = app;
module.exports.attachPlayerSockets = attachPlayerSockets;
