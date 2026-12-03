'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { useLanguage } from '@/hooks/useLanguage';
import { ApiError, getMyTaunts, saveMyTaunt } from '@/lib/api';
import { t } from '@/lib/i18n';
import type { TauntSlot } from '@/types/taunts';
import { AVATAR_IDS, getLegendaryCreature } from '@/utils/avatar';

export default function CustomTaunts({ avatarId }: { avatarId: string | null }) {
  const { session } = useAccount();
  const token = session?.access_token;
  if (!token) return null;
  return <TauntSettings key={session?.user?.id} token={token} avatarId={avatarId} />;
}

function TauntSettings({ token, avatarId }: { token: string; avatarId: string | null }) {
  useLanguage();
  const [slots, setSlots] = useState<TauntSlot[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    let active = true;
    getMyTaunts(token).then(response => { if (active) setSlots(response.slots); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [token, attempt]);
  useEffect(() => () => { audio.current?.pause(); }, []);

  async function preview(url: string) {
    audio.current?.pause();
    const next = new Audio(url);
    audio.current = next;
    await next.play();
  }

  return <section className="space-y-4 pt-2" aria-label={t('taunts.title')}>
    <p className="text-sm text-paper/70">{t('taunts.description')}</p>
    <details className="text-xs text-paper/70">
      <summary className="w-fit cursor-pointer">{t('taunts.recordingRules')}</summary>
      <p className="mt-1">{t('taunts.avatarHelp')}</p>
    </details>
    {!avatarId || !(getLegendaryCreature(avatarId) || AVATAR_IDS.includes(avatarId)) ? <p role="status">{t('taunts.chooseAvatar')}</p> : null}
    {failed ? <button type="button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>{t('taunts.retry')}</button>
      : !slots ? <p role="status">{t('shared.loading')}</p>
        : slots.map(slot => <SlotEditor key={`${slot.outcome}-${slot.slot}`} initial={slot} token={token} avatarId={avatarId} preview={preview} />)}
  </section>;
}

function _saveError(cause: unknown): string {
  if (!(cause instanceof ApiError)) return t('taunts.saveFailed');
  const code = (cause.body as { code?: string } | undefined)?.code;
  if (code === 'site_recording_limit') return t('taunts.siteLimit');
  if (code === 'recording_credits_unavailable') return t('taunts.creditsUnavailable');
  if (cause.status === 429 && code === 'save_rate_limited') return t('taunts.rateLimited');
  if (cause.status === 502 && code === 'audio_too_long') return t('taunts.tooLongAudio');
  const key = ({ 400: 'invalid', 403: 'signIn', 409: 'busy', 429: 'quota', 502: 'generationFailed', 503: 'unavailable' } as Record<number, string>)[cause.status];
  return t(`taunts.${key ?? 'saveFailed'}`);
}

function SlotEditor({ initial, token, avatarId, preview }: {
  initial: TauntSlot;
  token: string;
  avatarId: string | null;
  preview: (url: string) => Promise<void>;
}) {
  const language = useLanguage();
  const [saved, setSaved] = useState(initial);
  const [now, setNow] = useState(Date.now);
  const [text, setText] = useState(initial.text);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'saved' | 'blocked' | null>(null);
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const trimmed = text.trim();
  const count = Array.from(trimmed).length;
  const invalid = count > 30 || /[\p{Cc}]/u.test(text);
  const validAvatar = !!avatarId && (getLegendaryCreature(avatarId) || AVATAR_IDS.includes(avatarId));
  const needsRecording = !!trimmed && (trimmed !== saved.text || avatarId !== saved.avatarId || !saved.audioUrl);
  const resetTime = Date.parse(saved.resetAt);
  const resetPassed = now >= resetTime;
  const remaining = resetPassed ? 4 : saved.remaining;
  const quotaReached = remaining === 0 && needsRecording;
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const delay = resetTime - now;
    const timer = delay > 0 ? setTimeout(refresh, Math.min(delay + 1, 2 ** 31 - 1)) : undefined;
    window.addEventListener('focus', refresh);
    return () => { clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [resetTime, now]);
  const label = t(saved.outcome === 'given' ? 'taunts.given' : 'taunts.denied', { number: saved.slot + 1 });
  const id = `taunt-${saved.outcome}-${saved.slot}`;
  const reset = remaining === 0 && new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(resetTime);

  async function replay(url: string) {
    try { await preview(url); }
    catch { if (active.current) setStatus('blocked'); }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || invalid || !validAvatar || quotaReached || !avatarId) return;
    setPending(true);
    setError(null);
    setStatus(null);
    let updated: TauntSlot;
    try {
      ({ slot: updated } = await saveMyTaunt(token, saved.outcome, saved.slot, { text: trimmed, avatarId }));
    } catch (cause) {
      if (active.current) { setError(_saveError(cause)); setPending(false); }
      return;
    }
    if (!active.current) return;
    setSaved(updated);
    setText(updated.text);
    setPending(false);
    setStatus('saved');
    if (updated.audioUrl) await replay(updated.audioUrl);
  }

  return <form onSubmit={submit} className="space-y-1">
    <label htmlFor={id} className="block text-sm font-semibold">{label}</label>
    <input id={id} value={text} disabled={pending} aria-invalid={invalid} aria-describedby={`${id}-help`}
      onChange={event => { setText(event.target.value); setError(null); setStatus(null); }}
      className="block w-full rounded-md border border-sage bg-felt px-2 py-1 text-paper disabled:opacity-60" />
    <p id={`${id}-help`} className="text-xs text-paper/70">{t('taunts.characters', { count })} · {t('taunts.remaining', { remaining })}</p>
    {invalid && <p role="alert" className="text-sm">{t('taunts.invalid')}</p>}
    {reset && <p className="text-sm">{t('taunts.reset', { date: reset })}</p>}
    {saved.audioUrl && saved.avatarId !== avatarId && <p className="text-sm">{t('taunts.avatarMismatch')}</p>}
    <div className="flex gap-2">
      <button type="submit" disabled={pending || invalid || !validAvatar || quotaReached}
        className="rounded-lg bg-copper px-3 py-1 font-semibold text-felt disabled:opacity-60">{t(pending ? 'taunts.creating' : 'taunts.save')}</button>
      {saved.audioUrl && <button type="button" disabled={pending} onClick={() => { void replay(saved.audioUrl!); }}
        className="rounded-lg border border-sage px-3 py-1">{t('taunts.replay')}</button>}
    </div>
    {status && <p role="status" className="text-sm">{t(status === 'blocked' ? 'taunts.playbackBlocked' : 'taunts.saved')}</p>}
    {error && <p role="alert" className="text-sm">{error}</p>}
  </form>;
}
