'use client';

import type { DailyCall, DailyParticipantsObject } from '@daily-co/daily-js';
import { useLayoutEffect, useState } from 'react';
import { useSafety } from '@/contexts/SafetyContext';

export const VOICE_BLOCK_CONFIRM_MS = 5_000;
const _ALONE_MS = 1_000;

interface WatchedCall {
  call: DailyCall;
  /** Turns the mic off, or back to what the player chose. */
  onHold: (isHeld: boolean) => void;
  onUnconfirmed: () => void;
  hasJoined: boolean;
  /** The first moments are over: someone else is listed and counted, or a second passed. */
  isSettled: boolean;
  isHeld: boolean;
  /** People here whose block the server did not save. They count as blocked for the rest of the wait. */
  unsaved: ReadonlySet<string>;
  settling?: ReturnType<typeof setTimeout>;
  confirming?: ReturnType<typeof setTimeout>;
}

/** The blocked people in the call who can still hear me. */
export function whoStillHears(participants: DailyParticipantsObject, myId: string, blocked: ReadonlySet<string>): string[] {
  return Object.values(participants).filter(person => {
    if (person.local || !blocked.has(person.user_id)) return false;
    const limit = person.permissions?.canReceive?.byUserId?.[myId];
    return !(limit === false || (typeof limit === 'object' && limit.audio === false));
  }).map(person => person.user_id);
}

const _keep = (ids: ReadonlySet<string>, isKept: (id: string) => boolean) => new Set([...ids].filter(isKept));

function _createRule() {
  let blocked: ReadonlySet<string> = new Set();
  /** Blocks from before the last call ended. Their requests must not end a later call. */
  let earlier: ReadonlySet<string> = new Set();
  let watched: WatchedCall | null = null;

  function check() {
    if (!watched) return;
    const people = watched.call.participants();
    const unwanted = new Set([...blocked, ...watched.unsaved]);
    let isUnsure = false;
    if (unwanted.size === 0) watched.isSettled ||= watched.hasJoined;
    else {
      // After a join Daily lists people one by one, and its list or its count can come first.
      const listed = Object.keys(people).length;
      const counted = watched.call.participantCounts().present;
      watched.isSettled ||= Math.min(listed, counted) > 1;
      isUnsure = !watched.isSettled || listed < counted;
    }
    if (watched.isSettled) clearTimeout(watched.settling);

    const hearing = whoStillHears(people, people.local?.user_id ?? '', unwanted);
    if (!isUnsure) watched.unsaved = _keep(watched.unsaved, id => hearing.includes(id));

    const mustHold = isUnsure || hearing.length > 0;
    if (mustHold && watched.hasJoined) watched.confirming ??= setTimeout(watched.onUnconfirmed, VOICE_BLOCK_CONFIRM_MS);
    else {
      clearTimeout(watched.confirming);
      watched.confirming = undefined;
    }

    const isMicBack = mustHold && watched.hasJoined && people.local?.tracks?.audio?.state !== 'off';
    if (mustHold === watched.isHeld && !isMicBack) return;
    watched.isHeld = mustHold;
    watched.onHold(mustHold);
  }

  return {
    check,
    isHeld: () => !!watched?.isHeld,
    setBlocked(playerIds: ReadonlySet<string>, failed: ReadonlySet<string>) {
      if (watched) {
        const { unsaved } = watched;
        watched.unsaved = _keep(failed, id => unsaved.has(id) || (blocked.has(id) && !earlier.has(id)));
      }
      blocked = playerIds;
      earlier = _keep(earlier, id => blocked.has(id));
      check();
    },
    /** Call it once the microphone is open and before the join, so nobody hears the first moments. */
    watch(call: DailyCall, onHold: WatchedCall['onHold'], onUnconfirmed: WatchedCall['onUnconfirmed']) {
      watched = { call, onHold, onUnconfirmed, hasJoined: false, isSettled: false, isHeld: false, unsaved: new Set() };
      check();
    },
    joined() {
      if (!watched) return;
      const current = watched;
      current.hasJoined = true;
      check();
      if (current.isSettled) return;
      current.settling = setTimeout(() => {
        current.isSettled = true;
        check();
      }, _ALONE_MS);
    },
    end() {
      clearTimeout(watched?.settling);
      clearTimeout(watched?.confirming);
      watched = null;
      earlier = blocked;
    },
  };
}

/** Keeps the mic off while someone this player blocked can hear them, and gives up after five seconds. */
export function useVoiceBlocks() {
  const { blocked, failedBlocks } = useSafety();
  const [rule] = useState(_createRule);
  // Runs in the same tick as the press on Block, before any answer from the server.
  useLayoutEffect(() => rule.setBlocked(blocked, failedBlocks), [rule, blocked, failedBlocks]);
  return rule;
}
