'use strict';

function getAskTiming(speed, continuation, success, newlyShownCard = false) {
  const readCardMs = Math.max(1000, Math.round(speed / 3));
  const checkMs = continuation ? 0 : readCardMs;
  const replyLeadMs = newlyShownCard ? readCardMs : Math.min(400, Math.max(150, speed - 3000));
  const readMs = speed - 1000;
  const replyMs = success && !continuation ? readMs - checkMs : replyLeadMs;
  // The denied card stays readable until its final 440ms fade starts.
  const denialMs = continuation ? 1750 : readMs + 440 - checkMs - replyMs;
  const motionMs = success ? 2000 : denialMs;
  return { checkMs, replyMs, motionMs, pauseMs: 2000 };
}

module.exports = { getAskTiming };
