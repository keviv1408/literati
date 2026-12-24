'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');

const readSignals = new AsyncLocalStorage();
const SOCKET_READ_TIMEOUT_MS = 10_000;

function fetchWithSocketSignal(input, init) {
  const signal = readSignals.getStore();
  if (!signal) return fetch(input, init);
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
}

function withReadSignal(signal, read) {
  signal.throwIfAborted();
  return readSignals.run(signal, async () => read());
}

async function readForSocket(ws, read, timeoutMs = SOCKET_READ_TIMEOUT_MS) {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Socket admission read cancelled'));
  if (ws && ws.readyState !== 1) abort();
  controller.signal.throwIfAborted();
  ws?.once('close', abort);
  const timer = setTimeout(abort, timeoutMs);
  timer.unref?.();
  try {
    const cancelled = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    return await Promise.race([read(controller.signal), cancelled]);
  } finally {
    ws?.off('close', abort);
    clearTimeout(timer);
  }
}

module.exports = { fetchWithSocketSignal, withReadSignal, readForSocket };
