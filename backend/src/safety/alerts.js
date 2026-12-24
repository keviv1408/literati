'use strict';

const { runQuery } = require('./policy');

const RECIPIENT = 'literati.support@gmail.com';
const SEND_LIMIT_MS = 10_000;
const MAX_ERROR_LENGTH = 300;

function _settings() {
  const { RESEND_API_KEY: apiKey, SAFETY_ALERT_FROM: from } = process.env;
  return apiKey && from ? { apiKey, from } : null;
}

async function _send({ apiKey, from }, count) {
  const subject = count === 1 ? '1 report is waiting' : `${count} reports are waiting`;
  const page = new URL('/moderation', process.env.FRONTEND_URL).href;
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'literati' },
    body: JSON.stringify({ from, to: [RECIPIENT], subject, text: `${subject}.\n\n${page}` }),
    signal: AbortSignal.timeout(SEND_LIMIT_MS),
  });
  const reply = await response.text();
  if (!response.ok) throw new Error(`Resend answered ${response.status}: ${reply}`.slice(0, MAX_ERROR_LENGTH));
}

/** Emails how many reports are open, when there is a new one and the last try is 15 minutes old. Never fails. */
async function sendDueAlert(db) {
  const settings = _settings();
  if (!settings) return;
  try {
    const count = await runQuery(db.rpc('claim_report_alert'));
    if (!count) return;
    let failure = null;
    try {
      await _send(settings, count);
    } catch (error) {
      console.error('[safety] Could not send the report alert:', error.message);
      failure = error.message;
    }
    await runQuery(db.rpc('finish_report_alert', { p_error: failure }));
  } catch (error) {
    console.error('[safety] Could not check for waiting reports:', error.message);
  }
}

/** { configured, lastError } for the review page. Throws SafetyUnavailableError. */
async function alertStatus(db) {
  const [alert] = await runQuery(db.from('report_alerts').select('last_error'));
  return { configured: Boolean(_settings()), lastError: alert?.last_error ?? null };
}

module.exports = { sendDueAlert, alertStatus };
