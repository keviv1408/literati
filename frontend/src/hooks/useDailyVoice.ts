'use client';

import { useSafety } from '@/contexts/SafetyContext';
import { useLocalizedMessage } from '@/hooks/useLocalizedMessage';
import { useVoiceBlocks } from '@/hooks/useVoiceBlocks';
import { t } from '@/lib/i18n';
import { playerError } from '@/lib/playerError';
import { safetyCode } from '@/lib/safetyAnswer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DailyCall,
  DailyParticipant,
  DailyParticipantsObject,
} from '@daily-co/daily-js';
import { joinRoomVoice } from '@/lib/api';

export interface VoiceParticipantState {
  playerId: string;
  sessionId: string;
  displayName: string;
  local: boolean;
  connected: boolean;
  muted: boolean;
  /** Daily keeps this person's voice from this player. */
  isWithheld: boolean;
  audioTrack: MediaStreamTrack | null;
}

export interface VoiceSeatState {
  connected: boolean;
  muted: boolean;
  speaking: boolean;
  local: boolean;
}

interface UseDailyVoiceOptions {
  roomCode: string | null;
  bearerToken: string | null;
  isGuest: boolean;
  canJoin: boolean;
}

export interface UseDailyVoiceReturn {
  joinVoice: () => Promise<void>;
  leaveVoice: () => Promise<void>;
  toggleMic: () => void;
  clearError: () => void;
  isJoined: boolean;
  isJoining: boolean;
  isLeaving: boolean;
  isMicOn: boolean;
  canJoin: boolean;
  participantCount: number;
  participants: Record<string, VoiceParticipantState>;
  remoteAudioParticipants: VoiceParticipantState[];
  activeSpeakerId: string | null;
  error: string | null;
  getSeatState: (playerId: string | null | undefined) => VoiceSeatState | null;
}

function _getPlayerId(participant: DailyParticipant): string {
  return String(participant.user_id || participant.session_id || '').trim();
}

function _getAudioTrack(participant: DailyParticipant): MediaStreamTrack | null {
  return (
    participant.tracks?.audio?.persistentTrack ||
    participant.tracks?.audio?.track ||
    participant.audioTrack ||
    null
  );
}

function _normalizeParticipants(
  participantsObject: DailyParticipantsObject | undefined | null,
  localMicEnabled: boolean,
): Record<string, VoiceParticipantState> {
  const next: Record<string, VoiceParticipantState> = {};

  if (!participantsObject) return next;

  for (const participant of Object.values(participantsObject)) {
    if (!participant) continue;

    const playerId = _getPlayerId(participant);
    if (!playerId) continue;

    // The types do not list this reason. It has to look like someone who says nothing, not like a block.
    const off = participant.tracks?.audio?.off as { byCanReceivePermission?: boolean } | undefined;
    const isWithheld = !participant.local && !!off?.byCanReceivePermission;

    next[playerId] = {
      playerId,
      sessionId: participant.session_id,
      get displayName() { return participant.user_name || t('shared.player'); },
      local: Boolean(participant.local),
      connected: true,
      muted: participant.local
        ? !localMicEnabled || participant.tracks?.audio?.state === 'interrupted'
        : !isWithheld && participant.tracks?.audio?.state !== 'playable',
      isWithheld,
      audioTrack: _getAudioTrack(participant),
    };
  }

  return next;
}

// Daily allows one call object per window, even across game-page mounts.
let _destroyingCall = Promise.resolve();

export function useDailyVoice({
  roomCode,
  bearerToken,
  isGuest,
  canJoin,
}: UseDailyVoiceOptions): UseDailyVoiceReturn {
  const { restrictionOn, explainVoiceOff } = useSafety();
  const blocks = useVoiceBlocks();
  const eligible = Boolean(roomCode && bearerToken && !isGuest && canJoin);
  const session = useRef<AbortController | null>(null);
  const callObjectRef = useRef<DailyCall | null>(null);
  const wantsMicOn = useRef(false);
  const [participants, setParticipants] = useState<Record<string, VoiceParticipantState>>({});
  const [activeSpeakerSessionId, setActiveSpeakerSessionId] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'joining' | 'joined' | 'leaving'>('idle');
  const [isMicOn, setIsMicOn] = useState(false);
  const [error, setError] = useLocalizedMessage();

  const endCall = useCallback(async () => {
    if (!session.current) return;
    session.current.abort();
    session.current = null;
    blocks.end();
    const call = callObjectRef.current;
    callObjectRef.current = null;
    setParticipants({});
    setActiveSpeakerSessionId(null);
    setIsMicOn(false);
    if (call) {
      setStatus('leaving');
      _destroyingCall = call.destroy().catch(() => {});
      await _destroyingCall;
    }
    if (!session.current) setStatus('idle');
  }, [blocks]);

  const _show = useCallback((call: DailyCall) => {
    if (callObjectRef.current !== call) return;
    setIsMicOn(wantsMicOn.current);
    setParticipants(_normalizeParticipants(call.participants(), wantsMicOn.current && !blocks.isHeld()));
  }, [blocks]);

  const _setMic = useCallback((call: DailyCall, isOn: boolean) => {
    try {
      // Daily misses a pause that began while muted, so discard that microphone and let it open a new one.
      if (isOn && call.participants().local?.tracks.audio.persistentTrack?.muted) {
        call.setLocalAudio(false, { forceDiscardTrack: true });
      }
      call.setLocalAudio(isOn);
    } catch {
      setError(() => t('voice.microphoneUnavailable'));
      void endCall();
    }
  }, [setError, endCall]);

  const joinVoice = useCallback(async () => {
    // Asked before the microphone opens.
    if (restrictionOn('voice') && await explainVoiceOff()) return;
    if (session.current) return;
    if (!eligible || !roomCode || !bearerToken) {
      setError(() => t(isGuest ? 'voice.guestHint' : 'voice.seatRequired'));
      return;
    }

    const attempt = new AbortController();
    session.current = attempt;
    setError(null);
    setStatus('joining');

    const microphoneFailed = () => {
      if (attempt.signal.aborted) return;
      setError(() => t('voice.microphoneUnavailable'));
      void endCall();
    };
    try {
      const { default: Daily } = await import('@daily-co/daily-js');
      await _destroyingCall;
      if (attempt.signal.aborted) return;

      wantsMicOn.current = true;
      const call = Daily.createCallObject({
        activeSpeakerMode: true,
        // Daily restarts a microphone that an iPhone pauses, but only one it opened itself.
        audioSource: true,
        videoSource: false,
        startAudioOff: false,
        startVideoOff: true,
      });
      callObjectRef.current = call;
      const sync = () => {
        if (attempt.signal.aborted) return;
        const source = call.participants();
        const audio = source.local?.tracks.audio;
        if (audio?.state === 'blocked') {
          microphoneFailed();
          return;
        }
        if (audio?.off?.byRemoteRequest || audio?.off?.byCanSendPermission) wantsMicOn.current = false;
        blocks.check();
        _show(call);
      };
      call.on('participant-joined', sync);
      call.on('participant-updated', sync);
      call.on('participant-left', sync);
      call.on('participant-counts-updated', blocks.check);
      call.on('active-speaker-change', event => {
        if (!attempt.signal.aborted) setActiveSpeakerSessionId(event.activeSpeaker?.peerId ?? null);
      });
      call.on('camera-error', event => {
        if (event.errorMsg.audioOk !== true) microphoneFailed();
      });
      call.on('left-meeting', () => {
        if (!attempt.signal.aborted) void endCall();
      });
      call.on('error', event => {
        if (attempt.signal.aborted) return;
        setError(() => playerError(event.errorMsg, 'voice.unavailable'));
        void endCall();
      });
      call.on('nonfatal-error', event => {
        if (!attempt.signal.aborted) setError(() => playerError(event.errorMsg, 'voice.unavailable'));
      });

      // A refused microphone must not use up voice minutes.
      await call.startCamera();
      if (attempt.signal.aborted) return;
      if (call.participants().local?.tracks.audio.state === 'blocked') {
        microphoneFailed();
        return;
      }
      let wasHeld = false;
      blocks.watch(call, isHeld => {
        wasHeld = true;
        if (isHeld || wantsMicOn.current) _setMic(call, !isHeld);
        _show(call);
      }, () => {
        setError(() => t('safety.block.voiceLeft'));
        void endCall();
      });
      const credentials = await joinRoomVoice(roomCode, bearerToken, attempt.signal);
      if (attempt.signal.aborted) return;
      await call.join({ url: credentials.roomUrl, token: credentials.meetingToken });
      if (attempt.signal.aborted) return;
      // After a hold, "off" is not what the player or the room chose.
      if (!wasHeld && call.participants().local?.tracks.audio.state === 'off') wantsMicOn.current = false;
      blocks.joined();
      sync();
      if (!attempt.signal.aborted) setStatus('joined');
    } catch (cause) {
      if (attempt.signal.aborted) return;
      if (safetyCode(cause) === 'voice_off') {
        await endCall();
        if (!await explainVoiceOff()) setError(() => t('voice.unavailable'));
        return;
      }
      setError(() => cause instanceof Error && cause.name === 'NotAllowedError'
        ? t('voice.microphoneUnavailable') : playerError(cause, 'voice.unavailable'));
      await endCall();
    }
  }, [eligible, roomCode, bearerToken, isGuest, blocks, endCall, setError, _show, _setMic, restrictionOn, explainVoiceOff]);

  const leaveVoice = useCallback(() => {
    setError(null);
    return endCall();
  }, [endCall, setError]);

  const toggleMic = useCallback(() => {
    const call = callObjectRef.current;
    if (!call || status !== 'joined') return;
    setError(null);
    wantsMicOn.current = !wantsMicOn.current;
    if (!blocks.isHeld()) _setMic(call, wantsMicOn.current);
    _show(call);
  }, [status, blocks, setError, _setMic, _show]);

  useEffect(() => {
    const disconnect = () => { void endCall(); };
    window.addEventListener('pagehide', disconnect);
    return () => {
      window.removeEventListener('pagehide', disconnect);
      disconnect();
      setError(null);
    };
  }, [eligible, roomCode, endCall, setError]);

  const activeSpeakerId = useMemo(
    () =>
      Object.values(participants).find(
        (participant) => participant.sessionId === activeSpeakerSessionId && !participant.isWithheld,
      )?.playerId ?? null,
    [activeSpeakerSessionId, participants],
  );

  const participantCount = useMemo(
    () => Object.keys(participants).length,
    [participants],
  );

  const remoteAudioParticipants = useMemo(
    () =>
      Object.values(participants).filter(
        (participant) => !participant.local && Boolean(participant.audioTrack),
      ),
    [participants],
  );

  const getSeatState = useCallback(
    (playerId: string | null | undefined): VoiceSeatState | null => {
      if (!playerId) return null;

      const participant = participants[playerId];
      if (!participant) return null;

      return {
        connected: participant.connected,
        muted: participant.muted,
        speaking: activeSpeakerId === playerId,
        local: participant.local,
      };
    },
    [activeSpeakerId, participants],
  );

  return {
    joinVoice,
    leaveVoice,
    toggleMic,
    clearError: () => setError(null),
    isJoined: status === 'joined',
    isJoining: status === 'joining',
    isLeaving: status === 'leaving',
    isMicOn,
    canJoin: eligible,
    participantCount,
    participants,
    remoteAudioParticipants,
    activeSpeakerId,
    error,
    getSeatState,
  };
}
