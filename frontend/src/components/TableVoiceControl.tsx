'use client';

import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import AskSpeechBubbleOverlay, { type AskSpeechBubbleState } from '@/components/AskSpeechBubbleOverlay';
import { useSafety } from '@/contexts/SafetyContext';
import type { AskResultPayload, GamePlayer } from '@/types/game';
import { getReplyReadMs } from '@/hooks/useReactionBubble';
import { useLanguage } from '@/hooks/useLanguage';
import { useSyncLines } from '@/hooks/useSyncLines';
import { AUDIO_SETTINGS_CHANGED, getTableAudioContext } from '@/lib/audio';
import { soundManager } from '@/lib/soundManager';
import { customLineId, hasTableVoice, isLineGone, tableSpeechClip, tableVoiceUrl } from '@/lib/tableVoice';

type Props = {
  bubble: AskSpeechBubbleState | null;
  muted: boolean;
  botDelayMs?: number;
  isBatch?: boolean;
  roomCode: string;
  players: readonly GamePlayer[];
  move: AskResultPayload | null;
  latestAskId?: string;
  currentTurnId?: string | null;
  declarationActive: boolean;
  getDisplayName: (playerId: string) => string | undefined;
  onReply?: (success: boolean) => void;
};

type Clip = { ready: Promise<AudioBuffer>; buffer?: AudioBuffer };

/** One caption with its clip. `dropped` ends a custom line for good, wherever it is in the queue. */
type Line = { bubble: AskSpeechBubbleState; moveKey: unknown; dropped: boolean };

// About 20 two-second lines at 48 kHz: the last few turns replay at once, and older ones come back from the browser's cache.
const CLIP_MEMORY_BYTES = 8 * 1024 * 1024;

function _clipBytes({ buffer }: Clip) {
  return buffer ? buffer.length * buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT : 0;
}

// Clips are kept in the order they were last asked for, so the last one belongs to the current line.
function _dropOldClips(clips: Map<string, Clip>, playing: ReadonlyMap<AudioBufferSourceNode, GainNode>) {
  const inUse = new Set(Array.from(playing.keys(), node => node.buffer));
  let bytes = [...clips.values()].reduce((total, clip) => total + _clipBytes(clip), 0);
  for (const [url, clip] of [...clips].slice(0, -1)) {
    if (bytes <= CLIP_MEMORY_BYTES) return;
    if (!clip.buffer || inUse.has(clip.buffer)) continue;
    clips.delete(url);
    bytes -= _clipBytes(clip);
  }
}

function _customSpeaker(bubble: AskSpeechBubbleState | null): string | undefined {
  return bubble && bubble.variant !== 'ask' ? bubble.replySpeakerId : undefined;
}

/** True for a custom line whose player is blocked, or that the player list no longer has. */
function _isOver(bubble: AskSpeechBubbleState | null, blocked: ReadonlySet<string>, players: readonly GamePlayer[]) {
  if (!bubble || bubble.variant === 'ask' || !bubble.replySpeakerId) return false;
  const { replySpeakerId, replyAudioUrl } = bubble;
  return blocked.has(replySpeakerId) || (!!replyAudioUrl && isLineGone(players, replySpeakerId, replyAudioUrl));
}

function _trace(event: string, details: object) {
  console.debug('[table-voice]', JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

export default function TableVoiceControl({ bubble, muted, botDelayMs, isBatch = false, roomCode, players, move, latestAskId, currentTurnId, declarationActive, getDisplayName, onReply }: Props) {
  const language = useLanguage();
  const { blocked, heardLine } = useSafety();
  const clips = useRef(new Map<string, Clip>());
  const sources = useRef(new Map<AudioBufferSourceNode, GainNode>());
  const customLine = useRef<{ line: Line; node?: AudioBufferSourceNode } | null>(null);
  const playback = useRef<AbortController | null>(null);
  const clearCaptionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const queue = useRef(Promise.resolve());
  const active = !muted && hasTableVoice(language);
  const asker = players.find(player => player.playerId === move?.askerId);
  const clip = active && !isBatch && bubble ? tableSpeechClip(bubble, language, asker) : undefined;
  const url = active && clip ? (/^https?:\/\//.test(clip) ? clip : tableVoiceUrl(language, clip)) : undefined;
  const phase = bubble?.variant;
  const eventId = move?.voiceEventId;
  // A finished card animation can leave the same voice line playing into the quiet part of a turn.
  const moveKey = eventId ?? latestAskId ?? move;
  const [spoken, setSpoken] = useState<Line | null>(null);
  const readCue = useEffectEvent(() => ({ caption: bubble, replyReadMs: getReplyReadMs(botDelayMs) }));
  const readMove = useEffectEvent(() => ({
    roomCode, voiceEventId: move?.voiceEventId, serverTime: move?.serverTime, cardId: move?.cardId,
    askerId: move?.askerId, asker: move && getDisplayName(move.askerId),
    targetId: move?.targetId, target: move && getDisplayName(move.targetId),
  }));
  const readTable = useEffectEvent(() => ({ latestAskId, currentTurnId, visiblePhase: phase }));
  const isOver = useEffectEvent((caption: AskSpeechBubbleState) => _isOver(caption, blocked, players));
  const playReplyCue = useEffectEvent((success: boolean) => onReply?.(success));

  const load = useCallback((url: string, audio: AudioContext) => {
    const cached = clips.current.get(url);
    if (cached) {
      clips.current.delete(url);
      clips.current.set(url, cached);
      return cached.ready;
    }
    const decoding = (async () => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Recording unavailable');
      return audio.decodeAudioData(await response.arrayBuffer());
    })();
    const clip: Clip = { ready: decoding };
    clips.current.set(url, clip);
    decoding.then(buffer => {
      clip.buffer = buffer;
      _dropOldClips(clips.current, sources.current);
    }, () => { clips.current.delete(url); });
    return decoding;
  }, []);

  useEffect(() => {
    playback.current = document.hidden ? null : new AbortController();
    const playing = sources.current;
    const stop = () => {
      playback.current?.abort();
      playback.current = null;
      clearTimeout(clearCaptionTimer.current);
      setSpoken(null);
      for (const node of playing.keys()) node.stop();
      queue.current = Promise.resolve();
    };
    const updateVolume = () => {
      for (const gain of playing.values()) gain.gain.value = soundManager.volume;
    };
    window.addEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
    const onVisibilityChange = () => {
      if (document.hidden) stop();
      else playback.current ??= new AbortController();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener(AUDIO_SETTINGS_CHANGED, updateVolume);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stop();
    };
  }, [active, language, isBatch, roomCode, latestAskId, declarationActive, moveKey]);

  useEffect(() => {
    const signal = playback.current?.signal;
    if (!signal || !active || !phase || soundManager.volume === 0) return;
    const origin = readMove();
    if (declarationActive || (latestAskId && eventId !== latestAskId)) {
      _trace('skipped', { ...origin, phase, reason: 'superseded', ...readTable() });
      return;
    }
    const { caption, replyReadMs } = readCue();
    if (!caption || isOver(caption)) return;
    const line: Line = { bubble: caption, moveKey, dropped: false };
    if (_customSpeaker(caption)) customLine.current = { line };
    // A reply with nothing to play must not wait behind the question, which can outlast its reading time.
    const showSilentReply = (withCue: boolean) => {
      if (signal.aborted || line.dropped || (phase !== 'given' && phase !== 'denied')) return;
      if (withCue) playReplyCue(phase === 'given');
      setSpoken(line);
      clearTimeout(clearCaptionTimer.current);
      clearCaptionTimer.current = setTimeout(() => setSpoken(current => current === line ? null : current), replyReadMs);
    };
    if (!url) {
      _trace('silent', { ...origin, phase, reason: isBatch ? 'multi-card' : 'no-recording' });
      if (!isBatch) showSilentReply(true);
      return;
    }
    const audio = getTableAudioContext();
    if (!audio) {
      _trace('silent', { ...origin, phase, reason: 'audio-locked' });
      // Sound effects share the locked context, so only the caption can help here.
      showSilentReply(false);
      return;
    }
    const queued = performance.now();
    _trace('queued', { ...origin, phase, clip });
    const onFailure = (cause: Error) => {
      if (!signal.aborted) _trace('playback-failed', { ...origin, phase, reason: cause.message });
      showSilentReply(true);
    };
    // Decode the reply while the question plays so the handoff needs no extra network wait.
    void load(url, audio).then(buffer => {
      if (signal.aborted || line.dropped || (phase === 'ask' && readTable().visiblePhase !== 'ask')) return;
      queue.current = queue.current.then(async () => {
        if (signal.aborted || line.dropped) return;
        const gain = audio.createGain();
        gain.gain.value = soundManager.volume;
        gain.connect(audio.destination);
        const node = audio.createBufferSource();
        node.buffer = buffer;
        node.connect(gain);
        sources.current.set(node, gain);
        if (customLine.current?.line === line) customLine.current.node = node;
        const readUntil = performance.now() + (phase === 'ask' ? 0 : replyReadMs);
        try {
          await new Promise<void>(resolve => {
            node.onended = () => {
              _trace('ended', { ...origin, phase, clip, interrupted: signal.aborted, ...readTable() });
              resolve();
            };
            _trace('scheduled', { ...origin, phase, clip, ...readTable(), queueMs: Math.round(performance.now() - queued),
              durationMs: Math.round(buffer.duration * 1000) });
            setSpoken(line);
            node.start(audio.currentTime + 0.02);
          });
        } finally {
          if (!signal.aborted) {
            const clear = () => setSpoken(current => current === line ? null : current);
            const remaining = readUntil - performance.now();
            if (remaining > 0) clearCaptionTimer.current = setTimeout(clear, remaining);
            else clear();
          }
          sources.current.delete(node);
          node.disconnect();
          gain.disconnect();
        }
      }).catch(onFailure);
    }).catch(onFailure);
  }, [active, clip, url, phase, load, eventId, isBatch, latestAskId, declarationActive, moveKey, roomCode, language]);

  useEffect(() => {
    const custom = customLine.current;
    if (!custom || !_isOver(custom.line.bubble, blocked, players)) return;
    customLine.current = null;
    custom.line.dropped = true;
    // The question before it belongs to another player and plays on.
    if (custom.node && sources.current.has(custom.node)) custom.node.stop();
    setSpoken(current => current === custom.line ? null : current);
  }, [blocked, players]);

  let current = active && !isBatch && !declarationActive && spoken && spoken.moveKey === moveKey
    ? spoken.bubble : bubble;
  // A spoken question is kept from when it began, and a name can change after that.
  if (current?.variant === 'ask' && current.targetName && move) current = { ...current, targetName: getDisplayName(move.targetId) };
  const speakerId = _customSpeaker(current);
  const visible = _isOver(current, blocked, players) ? null : current;
  const heard = visible && visible.variant !== 'ask' ? visible : undefined;
  const lineId = heard?.replyAudioUrl && customLineId(heard.replyAudioUrl);
  const lineText = heard?.replyLine;
  useEffect(() => {
    if (speakerId && lineId && lineText && !blocked.has(speakerId)) heardLine(speakerId, { lineId, text: lineText, roomCode });
  }, [speakerId, lineId, lineText, roomCode, blocked, heardLine]);
  useSyncLines(players);

  return visible ? <AskSpeechBubbleOverlay bubble={visible} players={players} /> : null;
}
