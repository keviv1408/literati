'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { useAccount } from '@/contexts/AccountContext';
import { useSafety } from '@/contexts/SafetyContext';
import { useLanguage } from '@/hooks/useLanguage';
import { ApiError, createMyTaunt, getMyTaunts, saveMyTaunt } from '@/lib/api';
import { t } from '@/lib/i18n';
import { rewardName } from '@/lib/rewardNames';
import { safetyCode } from '@/lib/safetyAnswer';
import type { TauntAllowance, TauntOutcome, TauntSlot } from '@/types/taunts';
import { AVATAR_IDS, getLegendaryCreature } from '@/utils/avatar';
import Avatar from './Avatar';
import RestrictionNotice from './safety/RestrictionNotice';

export default function CustomTaunts({ avatarId }: { avatarId: string | null }) {
  const { session } = useAccount();
  const { ageGroup } = useSafety();
  useLanguage();
  if (!session?.access_token || ageGroup === '13_to_17') return null;
  if (ageGroup !== 'adult') return <p role="alert" className="pb-3 text-sm">{t('safety.uncheckedAccount')}</p>;
  if (!avatarId || !(getLegendaryCreature(avatarId) || AVATAR_IDS.includes(avatarId))) {
    return <p role="status" className="pb-3 text-sm text-paper-muted">{t('taunts.chooseAvatar')}</p>;
  }
  return <TauntSettings key={session.user?.id} token={session.access_token} avatarId={avatarId} />;
}

const _REFUSALS: Record<string, string> = {
  text_refused: 'safety.lines.refused',
  text_refused_limited: 'safety.lines.limited',
  safety_unavailable: 'safety.uncheckedAccount',
  lines_off: 'taunts.saveFailed',
};

function _saveError(cause: unknown): string {
  const refusal = _REFUSALS[safetyCode(cause) ?? ''];
  if (refusal) return t(refusal);
  if (!(cause instanceof ApiError)) return t('taunts.saveFailed');
  const code = (cause.body as { code?: string } | undefined)?.code;
  if (code === 'site_recording_limit') return t('taunts.siteLimit');
  if (code === 'recording_credits_unavailable') return t('taunts.creditsUnavailable');
  if (cause.status === 429 && code === 'save_rate_limited') return t('taunts.rateLimited');
  if (cause.status === 502 && code === 'audio_too_long') return t('taunts.tooLongAudio');
  const key = ({ 400: 'invalid', 403: 'signIn', 409: 'busy', 429: 'quota', 502: 'generationFailed', 503: 'unavailable' } as Record<number, string>)[cause.status];
  return t(`taunts.${key ?? 'saveFailed'}`);
}

/** A hidden line stays in the list, so its owner learns what happened to it. */
const _isShown = (slot: TauntSlot, avatarId: string) => slot.hidden || (slot.avatarId === avatarId && !!slot.text && !!slot.audioUrl);

function TauntSettings({ token, avatarId }: { token: string; avatarId: string }) {
  const language = useLanguage();
  const { restrictionOn, refresh: refreshSafety } = useSafety();
  const off = restrictionOn('lines');
  const isOff = !!off;
  const [library, setLibrary] = useState<{ avatarId: string; slots: TauntSlot[] | null }>();
  const [allowance, setAllowance] = useState<TauntAllowance>();
  const [attempt, setAttempt] = useState(0);
  const [now, setNow] = useState(Date.now);
  const writes = useRef(0);
  const audio = useRef<HTMLAudioElement | null>(null);
  const titleId = useId();
  const name = rewardName(avatarId);
  const slots = library?.avatarId === avatarId ? library.slots : undefined;
  const resetTime = Date.parse(allowance?.resetAt ?? '');
  const remaining = now >= resetTime ? 10 : allowance?.remaining;

  function _updateAllowance({ remaining, resetAt }: TauntAllowance) {
    setAllowance(current => {
      if (current && (Date.parse(current.resetAt) > Date.parse(resetAt) ||
          (current.resetAt === resetAt && current.remaining <= remaining))) return current;
      return { remaining, resetAt };
    });
  }

  useEffect(() => {
    let active = true;
    async function _load() {
      try {
        while (active) {
          const startedAt = writes.current;
          const response = await getMyTaunts(token, avatarId);
          if (!active) return;
          // A read that raced a save can still contain the previous library.
          if (startedAt !== writes.current) continue;
          setLibrary({ avatarId, slots: response.slots.filter(slot => _isShown(slot, avatarId)) });
          _updateAllowance(response);
          return;
        }
      } catch {
        if (active) setLibrary(current => current?.avatarId === avatarId ? current : { avatarId, slots: null });
      }
    }
    void _load();
    return () => { active = false; };
  }, [avatarId, token, attempt]);

  // It may be over by now.
  useEffect(() => { if (isOff) void refreshSafety(); }, [isOff, refreshSafety]);

  useLayoutEffect(() => () => {
    audio.current?.pause();
    audio.current = null;
  }, [avatarId]);

  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const delay = resetTime - now;
    const timer = delay > 0 ? setTimeout(refresh, Math.min(delay + 1, 2 ** 31 - 1)) : undefined;
    window.addEventListener('focus', refresh);
    return () => { clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [resetTime, now]);

  function _applySave(slot: TauntSlot) {
    writes.current++;
    _updateAllowance(slot);
    setLibrary(current => {
      if (!current?.slots || current.avatarId !== avatarId) return current;
      const slots = current.slots.filter(existing => existing.outcome !== slot.outcome || existing.slot !== slot.slot);
      if (_isShown(slot, avatarId)) slots.push(slot);
      slots.sort((a, b) => a.slot - b.slot);
      return { avatarId, slots };
    });
  }

  function _monthlyLimit() {
    if (allowance && resetTime > Date.now()) _updateAllowance({ ...allowance, remaining: 0 });
    setAttempt(value => value + 1);
  }

  async function _preview(url: string) {
    audio.current?.pause();
    const next = new Audio(url);
    audio.current = next;
    try { await next.play(); }
    catch (error) { if (audio.current === next) throw error; }
  }

  return <section aria-labelledby={titleId} className="space-y-3 pb-2">
    <div className="flex items-center gap-3 rounded-xl bg-felt-hover/70 p-3">
      <div aria-hidden="true" className="shrink-0">
        <Avatar avatarId={avatarId} displayName={name} variant="platform" size="lg" />
      </div>
      <div className="min-w-0">
        <h2 id={titleId} className="text-balance font-serif text-2xl leading-tight text-paper">{t('taunts.characterTitle', { name })}</h2>
        <p className="mt-1 text-pretty text-sm leading-snug text-paper-muted">{t('taunts.description')}</p>
      </div>
    </div>
    {off && <RestrictionNotice {...off} />}
    {!off && remaining !== undefined && <div className="px-1 text-sm tabular-nums text-gold" role="status">
      <p>{t('taunts.remaining', { remaining })}</p>
      {remaining === 0 && <p className="text-paper-muted">{t('taunts.reset', { date: new Intl.DateTimeFormat(language, {
        month: 'short', day: 'numeric', timeZone: 'UTC',
      }).format(resetTime) })}</p>}
    </div>}
    {slots === null ? <button type="button" className="min-h-11 rounded-lg px-2 text-sm text-gold underline"
      onClick={() => { setLibrary(undefined); setAttempt(value => value + 1); }}>{t('taunts.retry')}</button>
      : slots ? (['given', 'denied'] as const).map(outcome => <OutcomeEditor key={`${avatarId}-${outcome}`} outcome={outcome}
          slots={slots.filter(slot => slot.outcome === outcome)} token={token} avatarId={avatarId} remaining={remaining ?? 0} canWrite={!off}
          onSave={_applySave} onMonthlyLimit={_monthlyLimit} preview={_preview} />)
        : <p role="status" className="text-sm">{t('shared.loading')}</p>}
    <details className="border-t border-sage/25 text-sm text-paper-muted">
      <summary className="min-h-11 w-fit cursor-pointer content-center rounded-sm px-1 text-paper focus-visible:outline-2 focus-visible:outline-gold">{t('taunts.recordingRules')}</summary>
      <p className="pb-2 text-pretty">{t('taunts.avatarHelp')}</p>
    </details>
  </section>;
}

function OutcomeEditor({ outcome, slots, remaining, canWrite, token, avatarId, onSave, onMonthlyLimit, preview }: {
  outcome: TauntOutcome;
  slots: TauntSlot[];
  remaining: number;
  canWrite: boolean;
  token: string;
  avatarId: string;
  onSave: (slot: TauntSlot) => void;
  onMonthlyLimit: () => void;
  preview: (url: string) => Promise<void>;
}) {
  const id = useId();
  const { refresh } = useSafety();
  const group = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const active = useRef(true);
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [pending, setPending] = useState<'new' | number | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const trimmed = text.trim();
  const count = Array.from(trimmed).length;
  const invalid = count > 30 || /[\p{Cc}]/u.test(text);
  const canGenerate = !!trimmed && !invalid && pending === null && remaining > 0;
  const showComposer = adding || !!text || slots.every(slot => slot.hidden);

  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { if (adding) input.current?.focus(); }, [adding]);

  function _focusAfterUpdate() {
    requestAnimationFrame(() => {
      if (active.current && document.activeElement === document.body) (addButton.current ?? input.current ?? group.current)?.focus();
    });
  }

  async function _play(url: string) {
    try { await preview(url); }
    catch { if (active.current) setStatus(t('taunts.blockedPlay')); }
  }

  async function _generate(event: FormEvent) {
    event.preventDefault();
    if (!canGenerate) return;
    setPending('new');
    setError('');
    setStatus('');
    try {
      const { slot } = await createMyTaunt(token, outcome, { text: trimmed, avatarId });
      onSave(slot);
      if (!active.current) return;
      setText('');
      setAdding(false);
      setStatus(t('taunts.saved'));
      _focusAfterUpdate();
      if (slot.avatarId === avatarId && slot.audioUrl) void _play(slot.audioUrl);
    } catch (cause) {
      if (cause instanceof ApiError && (cause.body as { code?: string } | undefined)?.code === 'monthly_recording_limit') onMonthlyLimit();
      // The notice comes with the fresh state.
      if (safetyCode(cause) === 'lines_off') void refresh();
      if (active.current) setError(_saveError(cause));
    } finally {
      if (active.current) setPending(null);
    }
  }

  async function _remove(slot: TauntSlot) {
    if (pending !== null) return;
    setPending(slot.slot);
    setError('');
    setStatus('');
    try {
      const response = await saveMyTaunt(token, outcome, slot.slot, { text: '', avatarId });
      onSave(response.slot);
      if (active.current) {
        setStatus(t('taunts.removed'));
        _focusAfterUpdate();
      }
    } catch {
      if (active.current) setError(t('taunts.removeFailed'));
    } finally {
      if (active.current) setPending(null);
    }
  }

  return <div ref={group} role="group" aria-labelledby={`${id}-heading`} tabIndex={-1}
    className="rounded-xl bg-felt-inset/70 px-3 pt-3 pb-1 focus-visible:outline-2 focus-visible:outline-gold">
    <h3 id={`${id}-heading`} className="mb-2 text-balance font-semibold text-paper">{t(`taunts.${outcome}`)}</h3>
    {slots.length > 0 && <ul className="divide-y divide-sage/20">
      {slots.map(slot => <li key={slot.slot} className="flex items-center gap-1">
        {!slot.hidden && <button type="button" aria-label={t('taunts.playLine', { text: slot.text })} onClick={() => { setStatus(''); if (slot.audioUrl) void _play(slot.audioUrl); }}
          className="grid size-11 shrink-0 place-items-center rounded-lg text-gold hover:bg-felt-hover">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15l13-7.5z" /></svg>
        </button>}
        <span className="min-w-0 flex-1 wrap-anywhere text-sm">
          {slot.text}
          {slot.hidden && <span className="block py-2 text-paper-muted">{t('safety.lines.hidden')}{canWrite && remaining > 0 && ` ${t('safety.lines.replace')}`}</span>}
        </span>
        <button type="button" aria-label={slot.text ? t('taunts.removeLine', { text: slot.text }) : t('safety.lines.remove')} disabled={pending !== null} onClick={() => void _remove(slot)}
          className="grid size-11 shrink-0 place-items-center rounded-lg text-paper-muted hover:bg-felt-hover hover:text-paper disabled:opacity-50">
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7" />
          </svg>
        </button>
      </li>)}
    </ul>}
    {!canWrite ? null : showComposer ? <form onSubmit={_generate} className={slots.length ? 'border-t border-sage/25 pt-2' : ''}>
      <label htmlFor={id} id={`${id}-label`} className="sr-only">{t('taunts.composerLabel')}</label>
      <div className="flex flex-wrap gap-2">
        <input ref={input} id={id} value={text} disabled={pending === 'new'} placeholder={t('taunts.placeholder')}
          aria-labelledby={`${id}-heading ${id}-label`} aria-invalid={invalid} aria-describedby={`${id}-count`}
          onChange={event => { setText(event.target.value); setError(''); setStatus(''); }}
          className="min-h-11 min-w-0 flex-[1_1_7rem] rounded-lg border border-sage/70 bg-felt px-2.5 text-base text-paper placeholder:text-paper/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold disabled:opacity-60" />
        <button type="submit" disabled={!canGenerate}
          className="min-h-11 min-w-11 rounded-lg bg-copper px-3 text-sm font-semibold text-felt enabled:hover:bg-copper-hover disabled:opacity-50">
          {t(pending === 'new' ? 'taunts.creating' : 'taunts.generate')}
        </button>
      </div>
      <p id={`${id}-count`} className="py-2 text-xs tabular-nums text-paper-muted">{t('taunts.characters', { count })}</p>
      {invalid && <p role="alert" className="pb-2 text-sm">{t('taunts.invalid')}</p>}
    </form> : <button type="button" ref={addButton} onClick={() => { setAdding(true); setStatus(''); }}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-md px-1 text-sm font-semibold text-gold hover:underline">
      <span aria-hidden="true">+</span>{t('taunts.addLine')}
    </button>}
    {status && <p role="status" className="pb-2 text-sm">{status}</p>}
    {error && <p role="alert" className="pb-2 text-sm">{error}</p>}
  </div>;
}
