'use strict';

const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { attachSocketRoute, guardUpgradeSocket } = require('../ws/socketRoute');

test('raw upgrade errors and handshake exceptions destroy only their socket', () => {
  const http = new EventEmitter();
  http.on('upgrade', guardUpgradeSocket);
  const wss = attachSocketRoute(http, /^\/private$/, jest.fn());
  jest.spyOn(wss, 'handleUpgrade').mockImplementation(() => { throw new Error('synthetic upgrade failure'); });

  for (const url of ['/unclaimed', '/private']) {
    const socket = Object.assign(new EventEmitter(), { destroy: jest.fn() });
    http.emit('upgrade', { url }, socket, Buffer.alloc(0));
    if (url === '/unclaimed') socket.emit('error', new Error('synthetic stream failure'));
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  }
  wss.close();
});

test('connection setup rejection terminates the accepted socket', async () => {
  const wss = attachSocketRoute(new EventEmitter(), /^\/private$/, async () => {
    throw new Error('synthetic setup failure');
  });
  const closed = new Promise(resolve => {
    const ws = Object.assign(new EventEmitter(), { terminate: resolve });
    wss.emit('connection', ws, {});
  });
  await closed;
  wss.close();
});

test('the inbound cap fits a complete half-suit assignment', () => {
  const wss = attachSocketRoute(new EventEmitter(), /^\/private$/, jest.fn());
  const cards = ['8_s', '9_s', '10_s', '11_s', '12_s', '13_s'];
  const teammates = [randomUUID(), randomUUID(), randomUUID()];
  const assignment = Object.fromEntries(cards.map((card, i) => [card, teammates[i % teammates.length]]));
  const message = JSON.stringify({ type: 'declare_suit', halfSuitId: 'high_s', assignment });
  expect(wss.options.maxPayload).toBe(4096);
  expect(Buffer.byteLength(message)).toBeLessThan(wss.options.maxPayload);
  wss.close();
});
