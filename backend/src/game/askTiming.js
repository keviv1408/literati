'use strict';

// Rounded up from the longest shipped question (2.40s) and reply (4.24s) for playback startup.
const QUESTION_WINDOW_MS = 2500;
const REPLY_WINDOW_MS = 4500;

function getAskTiming(speed, continuation, success, spokenBotHandoff) {
  const checkMs = continuation ? 0 : Math.min(1400, Math.max(1000, speed - 2000));
  const replyLeadMs = Math.min(400, Math.max(150, speed - 3000));
  const readMs = speed - 1000;
  const replyMs = success && !continuation ? readMs - checkMs : replyLeadMs;
  // The denied card stays readable until its final 440ms fade starts.
  const denialMs = continuation ? 1750 : readMs + 440 - checkMs - replyMs;
  const motionMs = success ? 2000 : denialMs;
  const pauseMs = spokenBotHandoff ? Math.max(2000, REPLY_WINDOW_MS - replyMs - motionMs) : 2000;
  return { checkMs: checkMs + (spokenBotHandoff ? QUESTION_WINDOW_MS : 0), replyMs, motionMs, pauseMs };
}

module.exports = { getAskTiming };
