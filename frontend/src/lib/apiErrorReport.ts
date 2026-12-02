import { trackEvent } from './analytics';

type Failure = { path: string; method: string; status: number };
export type ApiErrorSink = (failure: Failure | null) => void;

export const captureApiError: ApiErrorSink = failure => {
  if (failure) trackEvent('api_error', failure);
};

// Background recovery keeps retrying until success or navigation.
export const ignoreRetryFailure: ApiErrorSink = () => {};

export function createApiErrorReport() {
  let pending: Failure | null = null;
  let terminal = false;
  let reported = false;
  function _flush() {
    if (!terminal || reported || !pending) return;
    reported = true;
    captureApiError(pending);
  }
  return {
    record(failure: Failure | null) { pending = failure; _flush(); },
    finish() { terminal = true; _flush(); },
  };
}
