require('dotenv').config();

const http = require('http');
const { guardUpgradeSocket } = require('./ws/socketRoute');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const roomsRouter = require('./routes/rooms');
const voiceRouter = require('./routes/voice');
const { receiveDailyEvent, usageRouter } = require('./routes/voiceUsage');
const authRouter = require('./routes/auth');
const matchmakingRouter = require('./routes/matchmaking');
const liveGamesRouter = require('./routes/liveGames');
const statsRouter = require('./routes/stats');
const rewardsRouter = require('./routes/rewards');
const tauntsRouter = require('./routes/taunts');
const { startCleanupTimer, stopCleanupTimer } = require('./sessions/guestSessionStore');
const {
  startQueueCleanupTimer,
  stopQueueCleanupTimer,
} = require('./matchmaking/matchmakingQueue');
const { createWsServer } = require('./ws/wsServer');
const { attachRoomSocketServer } = require('./ws/roomSocketServer');
const { attachGameSocketServer } = require('./game/gameSocketServer');
const { attachLiveGamesSocketServer } = require('./ws/liveGamesSocketServer');
const { probeGameSavePool, closeGameSavePool } = require('./game/gameSaveTransport');
const { markStaleGamesAbandoned } = require('./game/gameState');
const { syncInProgressRoomsToLiveGamesStore } = require('./liveGames/syncLiveGamesStore');
const { getSupabaseClient } = require('./db/supabase');
const { getGameCount } = require('./game/gameStore');
const { getBlockedRoomCount } = require('./rooms/roomBlocklist');
const liveGamesStore = require('./liveGames/liveGamesStore');

const app = express();
const PORT = process.env.PORT || 3012;

// Render and similar hosts terminate TLS / proxy requests before they reach
// Express. Trust the first proxy hop in production so request.ip and
// express-rate-limit behave correctly with X-Forwarded-For.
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

// ── General rate limiting ──────────────────────────────────────────────────────
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
  skip: () => process.env.NODE_ENV === 'development',
});
// Daily delivers every player's events from shared addresses.
app.post('/api/voice/events', express.json({ limit: '10kb' }), receiveDailyEvent);
app.use(generalLimiter);

// ── Body parsing ──────────────────────────────────────────────────────────────
app.use(express.json({ limit: '10kb' }));
app.use(express.urlencoded({ extended: false }));

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

const HEALTH_DB_TIMEOUT_MS = 5_000;

app.get('/health/db', async (_req, res) => {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Supabase query timed out after ${HEALTH_DB_TIMEOUT_MS} ms`)),
      HEALTH_DB_TIMEOUT_MS
    );
  });
  try {
    const query = getSupabaseClient().from('rooms').select('id').limit(1);
    const { error } = await Promise.race([query, timeout]);
    if (error) throw error;
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    console.error('Health DB check failed:', err);
    res.status(503).json({ status: 'error', timestamp: new Date().toISOString() });
  } finally {
    clearTimeout(timer);
  }
});

// ── API routes ────────────────────────────────────────────────────────────────
app.use('/api/auth', authRouter);
app.use('/api/stats', statsRouter);
app.use('/api/rewards', rewardsRouter);
app.use('/api/taunts', tauntsRouter);
app.use('/api/rooms', roomsRouter);
app.use('/api/rooms', voiceRouter);
app.use('/api/voice', usageRouter);
app.use('/api/matchmaking', matchmakingRouter);
app.use('/api/live-games', liveGamesRouter);

// ── 404 catch-all ─────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Global error handler ──────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  // The parse error carries the raw body, which can hold a guest's recovery key.
  if (err.type === 'entity.parse.failed') {
    console.error('Rejected request body:', err.type);
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  console.error('Unhandled error:', err);
  res.status(500).json({ error: 'Internal server error' });
});

// ── Start server ───────────────────────────────────────────────────────────────
if (require.main === module) {
  // Start the guest-session cleanup timer before accepting connections.
  startCleanupTimer();

  // Start the matchmaking queue cleanup timer.
  startQueueCleanupTimer();

  // Create a plain Node.js HTTP server so the WebSocket server can share
  // the same port via the 'upgrade' event.
  const httpServer = http.createServer(app);
  httpServer.on('upgrade', guardUpgradeSocket);

  // Attach the game WebSocket server FIRST (path-based: /ws/game/<CODE>).
  // Handles all active gameplay messages.
  attachGameSocketServer(httpServer);

  // Attach the room WebSocket server (path-based: /ws/room/<CODE>).
  // It handles the upgrade event for matching paths and lets non-matching
  // paths fall through to the next handler.
  attachRoomSocketServer(httpServer);

  // Attach the live games WebSocket server (path: /ws/live-games).
  // Public, read-only feed of all active matchmaking games.
  attachLiveGamesSocketServer(httpServer);

  // Attach the legacy lobby WebSocket server (catch-all: /ws).
  // Registered AFTER roomSocketServer so it only sees connections that the
  // path-based handler did not claim.
  createWsServer(httpServer);

  // Node leaves an upgrade open when no listener answers it; every server above skips foreign paths.
  httpServer.on('upgrade', (req, socket) => {
    setTimeout(() => {
      if (socket.writable && socket.bytesWritten === 0) socket.destroy();
    }, 1000);
  });

  httpServer.listen(PORT, () => {
    console.log(`Literati backend listening on port ${PORT}`);
    console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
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
      })
      .finally(() => {
        syncInProgressRoomsToLiveGamesStore(supabase).catch((err) => {
          console.error('[startup] syncInProgressRoomsToLiveGamesStore failed:', err.message);
        });
      });
  });

  // ── Periodic sweep: mark stale games abandoned and log store sizes ────────
  // Runs every 30 minutes to catch any games that were missed by normal
  // end-of-game cleanup (e.g. server crash recovery, edge-case code paths).
  const SWEEP_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
  const sweepTimer = setInterval(() => {
    const supabase = getSupabaseClient();
    markStaleGamesAbandoned(supabase).catch((err) => {
      console.error('[sweep] markStaleGamesAbandoned failed:', err.message);
    });

    // Log in-memory store sizes for observability / leak detection.
    console.log(
      `[sweep] In-memory store sizes — ` +
      `games: ${getGameCount()}, ` +
      `blocklist rooms: ${getBlockedRoomCount()}, ` +
      `live games: ${liveGamesStore.size}`
    );
  }, SWEEP_INTERVAL_MS);
  // Prevent the sweep timer from keeping Node alive during shutdown.
  sweepTimer.unref();

  // Graceful shutdown: stop the cleanup timer and close the HTTP server.
  const shutdown = () => {
    console.log('Shutting down...');
    stopCleanupTimer();
    stopQueueCleanupTimer();
    clearInterval(sweepTimer);
    httpServer.close(async () => {
      await closeGameSavePool();
      console.log('Server closed.');
      process.exit(0);
    });
  };

  process.on('unhandledRejection', (reason) => {
    console.error('[server] Unhandled promise rejection:', reason);
  });
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = app;
