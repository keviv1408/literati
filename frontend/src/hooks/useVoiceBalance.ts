import { useEffect, useState } from 'react';
import { getVoiceBalance, type VoiceAllowance } from '@/lib/api';

const BALANCE_REFRESH_MS = 60_000;

export function useVoiceBalance(token: string | null) {
  const [result, setResult] = useState<{ token: string; balance: VoiceAllowance | null } | null>(null);

  useEffect(() => {
    if (!token) return;
    const bearer = token;
    let pending: AbortController | null = null;
    let lastStarted = -Infinity;
    async function refresh() {
      if (pending || document.hidden || performance.now() - lastStarted < BALANCE_REFRESH_MS) return;
      lastStarted = performance.now();
      const request = new AbortController();
      pending = request;
      const timeout = window.setTimeout(() => {
        request.abort(new DOMException('Request timed out', 'TimeoutError'));
      }, 8000);
      try {
        const result = await getVoiceBalance(bearer, request.signal);
        if (pending === request) setResult({ token: bearer, balance: result });
      } catch {
        if (pending === request) setResult({ token: bearer, balance: null });
      } finally {
        window.clearTimeout(timeout);
        pending = null;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, BALANCE_REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      pending?.abort();
      pending = null;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [token]);

  const current = result?.token === token ? result : null;
  return { balance: current?.balance ?? null, failed: current?.balance === null };
}
