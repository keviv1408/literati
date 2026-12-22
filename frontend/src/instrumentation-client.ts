import { keepUnsentTracking, redactUrls, reportPendingSocketDrop, startTracking, trackException } from '@/lib/analytics';

const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;

function _onError(event: ErrorEvent) {
  trackException(event.error ?? event.message);
}

function _onRejection(event: PromiseRejectionEvent) {
  trackException(event.reason);
}

async function _loadTracking(key: string) {
  // PostHog watches for errors itself once it starts.
  window.addEventListener('error', _onError);
  window.addEventListener('unhandledrejection', _onRejection);
  window.addEventListener('pagehide', keepUnsentTracking);
  const { default: posthog } = await import('posthog-js');
  posthog.init(key, {
    api_host: 'https://eu.i.posthog.com',
    defaults: '2026-08-30',
    autocapture: false,
    mask_personal_data_properties: true,
    custom_personal_data_properties: ['mc_cid', 'gad_source'],
    disable_session_recording: true,
    capture_exceptions: true,
    capture_pageview: 'history_change',
    // Remote config never loads with flags off; these keep the features off if flags come back.
    capture_heatmaps: false,
    capture_dead_clicks: false,
    capture_performance: false,
    // The /flags request sends person properties with the raw page URL and skips before_send.
    advanced_disable_flags: true,
    before_send: redactUrls,
  });
  window.removeEventListener('error', _onError);
  window.removeEventListener('unhandledrejection', _onRejection);
  startTracking(posthog);
  reportPendingSocketDrop();
}

if (key) {
  // Tracking must never stop the app from loading.
  void _loadTracking(key).catch(() => {});
}
