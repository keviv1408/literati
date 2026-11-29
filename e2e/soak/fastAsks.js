'use strict';

const askTiming = require('../../backend/src/game/askTiming');

const normalTiming = askTiming.getAskTiming;

// The soak exercises the same handoff with shorter visual beats while reconnect and turn clocks use real time.
askTiming.getAskTiming = (...args) => Object.fromEntries(
  Object.entries(normalTiming(...args)).map(([phase, ms]) => [phase, Math.round(ms / 25)]),
);
