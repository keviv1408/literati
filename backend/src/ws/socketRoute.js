'use strict';

const { WebSocketServer } = require('ws');

// A full declaration has six card-to-seat assignments, each with a UUID.
const MAX_CLIENT_MESSAGE_BYTES = 4 * 1024;

function guardUpgradeSocket(req, socket) {
  socket.on('error', () => socket.destroy());
}

function attachSocketRoute(httpServer, path, onConnection) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_MESSAGE_BYTES });
  wss.on('connection', async (ws, req) => {
    ws.on('error', () => ws.terminate());
    try {
      await onConnection(ws, req);
    } catch (err) {
      console.error('[ws] Connection setup failed:', err?.name);
      ws.terminate();
    }
  });

  httpServer.on('upgrade', (req, socket, head) => {
    if (!path.test((req.url || '').split('?', 1)[0])) return;
    try {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    } catch {
      socket.destroy();
    }
  });
  return wss;
}

module.exports = { attachSocketRoute, guardUpgradeSocket };
