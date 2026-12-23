/**
 * What the samples of three-players.mjs mean. Its check with made-up samples: node --test voice/measure.test.mjs
 *
 * A player is { letter, samples, stats, events, visits, isMuted? }:
 *   samples: { at, got, played, clock, audio }, one every 50 ms. `got` has the loudness in dB of each tone in what the
 *            browser received, `played` in what the app's audio elements play. `audio` is the state of each element.
 *   stats:   { at, sent, tracks, links, out }, one every 100 ms, from the browser's own count.
 */
export const HEARD_DB = -45;
/** For two players who must not hear each other. */
export const SILENT_DB = -60;
export const GAP_MS = 300;
const LONGEST_STEP_MS = 150;
/** For sound that was on its way when a mic went off, and for the way back. */
export const FADE_LIMIT_MS = 1_000;
/** After a dropout a browser can hold more than a second of sound. From the press on Block, it may play it this long. */
const OLDER_SOUND_LIMIT_MS = 2_000;
/** The app gives up after five seconds, and its page shows a moment later that A left voice. */
const MIC_BACK_LIMIT_MS = 6_000;
/** The press on Block has to show at once. */
const AT_ONCE_MS = 500;
/** In 100 ms of a real call a mic that was on sent 226 to 567 bytes, and one that was off about 15. */
const SOUND_BYTES = 200;
/** A pair that never hears each other for this long is a gap too. */
const NEVER_MS = 5_000;

export const between = (rows, from, to = Infinity) => rows.filter(({ at }) => at >= from && at <= to);
export const pairsOf = (players) => players.flatMap((listener) => players.filter((speaker) => speaker !== listener).map((speaker) => [listener, speaker]));

export const isPlayed = ({ played }, { letter }) => played[letter] >= HEARD_DB;

/** When the listener's app played the speaker's tone. */
export function playedAt(listener, speaker, from, to) {
  return between(listener.samples, from, to).filter((sample) => isPlayed(sample, speaker)).map(({ at }) => at);
}

/** The samples in which the listener's browser received the speaker's tone, also faintly: [{ at, db, isSpill }]. */
function _received(listener, speaker, from, to) {
  const loudness = between(listener.samples, from, to).map(({ at, got }) => ({ at, db: got[speaker.letter] }));
  // The start or end of another tone spills over into one faint sample.
  return loudness.map((sample, i) => ({ ...sample, isSpill: sample.db < HEARD_DB && !(loudness[i - 1]?.db >= SILENT_DB) && !(loudness[i + 1]?.db >= SILENT_DB) }))
    .filter(({ db }) => db >= SILENT_DB);
}

/** When the listener's browser received the speaker's tone, without what only spilled over. */
export function receivedAt(listener, speaker, from, to) {
  return _received(listener, speaker, from, to).filter(({ isSpill }) => !isSpill).map(({ at }) => at);
}

/** [{ from, ms }] of every time without a good sample. A sound clock that stands still repeats its last value. */
export function holesIn({ samples }, from, to) {
  const good = between(samples, from, to).filter(({ clock }, i, all) => i === 0 || clock === null || clock !== all[i - 1].clock);
  const times = [from, ...good.map(({ at }) => at), to];
  return times.slice(1).map((at, i) => ({ from: times[i], ms: at - times[i] })).filter(({ ms }) => ms > LONGEST_STEP_MS);
}

/** [{ from, ms }] of every silence of at least `least` ms, for a listener who should hear this speaker. */
export function silencesOf(listener, speaker, from, to, least = GAP_MS) {
  const silences = [];
  let since = null;
  const _end = (at) => {
    if (since !== null && at - since >= least) silences.push({ from: since, ms: at - since });
    since = null;
  };
  for (const sample of between(listener.samples, from, to)) {
    if (isPlayed(sample, speaker)) _end(sample.at);
    else since ??= sample.at;
  }
  _end(to);
  return silences;
}

/** When a player's own page said that the mic was off. The last one can still be open. */
export function micPauses({ events }) {
  const pauses = [];
  for (const { at, value: { mic } } of events.filter(({ kind }) => kind === 'state')) {
    const open = pauses.at(-1)?.to === null ? pauses.at(-1) : null;
    if (mic === 'off' && !open) pauses.push({ from: at, to: null });
    else if (mic !== 'off' && open) open.to = at;
  }
  return pauses;
}

function _without(ranges, { from, to }) {
  return ranges.flatMap((range) => [{ ...range, to: Math.min(range.to, from) }, { ...range, from: Math.max(range.from, to) }])
    .filter((range) => range.to > range.from);
}

/** Every gap of the whole call, for each pair while nothing keeps them apart. `blocks` are the times when A blocked B. */
export function gapsOf(players, blocks, end) {
  const [a, b] = players;
  return pairsOf(players).flatMap(([listener, speaker]) => {
    let ranges = listener.visits.flatMap((mine) => speaker.visits.map((theirs) => {
      const from = Math.max(mine.from, theirs.from);
      return { from, to: Math.min(mine.to ?? end, theirs.to ?? end), joinedAt: from };
    })).filter(({ from, to }) => to > from);
    const apart = [a, b].includes(listener) && [a, b].includes(speaker) ? blocks : [];
    const pauses = micPauses(speaker).map(({ from, to }) => ({ from, to: to === null ? null : to + FADE_LIMIT_MS }));
    for (const { from, to } of [...apart, ...pauses]) ranges = _without(ranges, { from, to: to ?? Infinity });
    return ranges.flatMap(({ from, to, joinedAt }) => {
      // Joining, or being unblocked, takes a while. A mic that comes back has had its time above.
      const isMicBack = pauses.some((pause) => pause.to === from) && playedAt(listener, speaker, joinedAt, from).length > 0;
      const [first] = isMicBack ? [from] : playedAt(listener, speaker, from, to);
      if (first === undefined) return to - from >= NEVER_MS ? [{ listener, speaker, from, ms: to - from }] : [];
      return silencesOf(listener, speaker, first, to).map((gap) => ({ listener, speaker, ...gap }));
    });
  }).sort((one, other) => one.from - other.from);
}

/** The longest time without a good row, between these two. */
function _longestStop(rows, isGood, from, to) {
  const times = [from, ...between(rows, from, to).filter(isGood).map(({ at }) => at), to];
  return Math.max(...times.slice(1).map((at, i) => at - times[i]));
}

const _grows = (count, least = 1) => (row, i, rows) => i === 0 || count(row) - count(rows[i - 1]) >= least;

/** One of Daily's events in words. */
export const nameOf = ({ kind, type, event, server, state }) => [kind, type, event ?? state, server].filter(Boolean).join(' ');

/** What the numbers around a gap show. `pings` has the times of the answers: { router, outside }. */
export function explain({ listener, speaker, from, ms }, players, pings) {
  const to = from + ms;
  const during = between(listener.samples, from, to);
  // Sound that arrived before runs out first, so the packets stop earlier.
  const start = from - FADE_LIMIT_MS;
  const _stopOf = (one, other) => _longestStop(between(one.stats, start, to), _grows(({ tracks }) => tracks[other.letter]?.packets ?? 0), start, to);
  const stop = _stopOf(listener, speaker);
  const _isStopped = (stopMs) => stopMs >= Math.max(250, ms / 2);
  // A track that nobody may hear had no packets before either.
  const tracks = pairsOf(players).filter(([one, other]) => {
    const before = between(one.stats, start - FADE_LIMIT_MS, start).map((row) => row.tracks[other.letter]?.packets ?? 0);
    return before.at(-1) > before[0];
  });
  const stopped = tracks.filter(([one, other]) => _isStopped(_stopOf(one, other))).length;
  const _added = (name, since) => {
    const counts = between(listener.stats, since, to + 200).map(({ tracks }) => tracks[speaker.letter]).filter(Boolean);
    return counts.length === 0 ? 0 : counts.at(-1)[name] - counts[0][name];
  };
  const lost = _added('lost', start);
  const concealedMs = Math.round(_added('concealed', from) / 48);
  const _isCounted = ({ stats }, isGood) => _longestStop(stats, isGood, start, to) <= GAP_MS;
  const unsent = _longestStop(between(speaker.stats, start, to), _grows(({ sent }) => sent, SOUND_BYTES), start, to);
  const quiet = Object.fromEntries(Object.entries(pings).map(([name, answers]) =>
    [name, _longestStop(answers.map((at) => ({ at })), () => true, start, to)]));
  const _isDown = (name) => quiet[name] >= Math.max(500, stop - 300);
  const noted = [...new Set(players.flatMap(({ events, letter }) => between(events, start, to)
    .filter(({ kind }) => ['network-connection', 'cpu-load-change', 'network-quality-change'].includes(kind))
    .map((event) => `${nameOf(event)} at ${letter}`)))];
  const holes = players.filter((player) => holesIn(player, from, to).length > 0).map(({ letter }) => letter);

  const _cause = () => {
    if (during.length === 0 || holes.includes(listener.letter)) return 'not clear, because samples are missing';
    if (during.filter(({ got }) => got[speaker.letter] >= HEARD_DB).length > during.length / 2) {
      return `the app: the sound came, and the page did not play it (${[...new Set(during.map(({ audio }) => audio[speaker.letter] ?? 'no element'))].join(', ')})`;
    }
    if (!_isCounted(speaker, () => true)) return `not clear, because numbers of ${speaker.letter}'s browser are missing`;
    // Also when the track is new.
    if (!_isCounted(listener, ({ tracks }) => tracks[speaker.letter])) return `not clear, because packet numbers of ${listener.letter}'s browser are missing`;
    if (_isStopped(unsent)) return "the speaker's browser: it sent no sound";
    if (!_isStopped(stop)) {
      if (concealedMs < ms / 2) return 'not clear';
      return lost > 0 ? 'packets got lost on the way' : 'this Mac: the packets came, and the browser had to make up the sound';
    }
    if (_isDown('router') && stopped === tracks.length) return 'the local network: pings and all tracks stopped together';
    if (_isDown('router')) return 'not clear';
    if (_isDown('outside')) return 'the internet connection: the router answered, the outside host did not';
    return 'Daily or the way to it: pings went on, packets stopped';
  };
  return [
    _cause(),
    `longest time without a packet ${stop} ms, on ${stopped} of ${tracks.length} tracks`,
    `${lost} packets lost`,
    `made-up sound ${concealedMs} ms`,
    `longest time without a ping answer: router ${quiet.router} ms, outside ${quiet.outside} ms`,
    `Daily's events: ${noted.join(', ') || 'none'}`,
  ].join(' | ');
}

/**
 * What a listener got of a speaker who should have gone quiet at `at`:
 *   heardTo: the end of the sound that began before `from` and never broke off
 *   againAt: when sound came back after that
 *   soundTo: when the last packet with sound arrived
 *   isCounted: whether there are samples and packet numbers for all of the time up to heardTo
 */
function _soundAfter(listener, speaker, at, from, to) {
  const heard = new Set(receivedAt(listener, speaker, at, to));
  const quietFrom = between(listener.samples, from, to).find((sample) => !heard.has(sample.at))?.at ?? to;
  const heardTo = [...heard].findLast((when) => when <= quietFrom) ?? at;
  const rows = between(listener.stats, at - AT_ONCE_MS, to).filter(({ tracks }) => tracks[speaker.letter]);
  const _isSound = _grows(({ tracks }) => tracks[speaker.letter].bytes, SOUND_BYTES);
  return {
    heardTo,
    againAt: [...heard].find((when) => when > quietFrom),
    soundTo: rows.findLast((row, i) => i > 0 && row.at >= at && _isSound(row, i, rows))?.at,
    isCounted: holesIn(listener, at, heardTo).length === 0 && _longestStop(rows, () => true, at, heardTo) <= GAP_MS,
  };
}

const _seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
const _after = (at, start) => (at === undefined || at === null ? 'never' : `after ${at - start} ms`);

/**
 * The verdict on one case: { problems, received, times }. It began at `at`, and everybody should have been in place from
 * `holdFrom` to `to`. `apart` says that A and B must not hear each other, and `isJoin` that this holds from `at` on,
 * because both limits have to be there at the join.
 */
export function judge(players, { at, holdFrom, to, apart = false, isJoin = false, leftVoice }) {
  const [a, b, c] = players;
  const _isApart = (listener, speaker) => apart && ![listener, speaker].includes(c);
  const problems = [];
  const times = [];
  const leftAt = a.events.find((event) => event.kind === 'message' && event.at >= at && event.value === leftVoice)?.at ?? null;

  for (const player of players) {
    for (const { from, ms } of holesIn(player, holdFrom, to)) problems.push(`no samples of ${player.letter} for ${ms} ms from ${from - at} ms`);
  }

  const received = players.map((listener) => {
    const during = between(listener.samples, holdFrom, to);
    return `${listener.letter} hears ${players.filter((speaker) => speaker !== listener).map((speaker) => {
      const loudest = Math.max(...during.map(({ got }) => got[speaker.letter]));
      const isSilent = _isApart(listener, speaker) || (leftAt !== null && [listener, speaker].includes(a));
      if (isSilent) {
        const isReceived = receivedAt(listener, speaker, holdFrom, to).length > 0;
        if (isReceived) problems.push(`${listener.letter} receives ${speaker.letter}`);
        return `${speaker.letter} ${isReceived ? 'YES' : 'no'} (received at most ${loudest} dB)`;
      }
      const share = during.filter((sample) => isPlayed(sample, speaker)).length / during.length;
      if (!(share > 0.5)) problems.push(`${listener.letter} does not hear ${speaker.letter} for half of the time or more`);
      const states = [...new Set(during.map(({ audio }) => audio[speaker.letter] ?? 'no element'))].join(', ');
      return `${speaker.letter} ${share === 1 ? 'yes' : `${Math.round(share * 100)}% of the time`} (received at most ${loudest} dB, ${states})`;
    }).join(', ')}`;
  });

  if (apart) {
    const pauses = micPauses(a).filter((pause) => pause.from <= to && (pause.to === null || pause.to >= at));
    const micBack = pauses.at(-1)?.to;
    if (leftAt !== null) times.push(`A left voice with the message ${_after(leftAt, at)}`);
    else times.push(pauses.length === 0 ? "A's mic was never off" : `A's mic was off ${pauses.map((pause) => `from ${pause.from - at} to ${pause.to === null ? 'the end' : `${pause.to - at} ms`}`).join(' and ')}`);
    if (!isJoin && !pauses.some((pause) => pause.from >= at && pause.from - at <= AT_ONCE_MS)) problems.push(`A's mic did not go off within ${AT_ONCE_MS} ms`);

    // The app counts from the join, or from the moment when it turned the mic off.
    const joinedAt = a.events.find((event) => event.kind === 'joined-meeting' && event.at >= at)?.at ?? at;
    const heldFrom = Math.max(joinedAt, pauses.at(-1)?.from ?? at);
    const heldTo = leftAt ?? (pauses.length > 0 ? micBack ?? Infinity : heldFrom);
    if (heldTo - heldFrom > MIC_BACK_LIMIT_MS) problems.push(`A's mic was off for more than ${MIC_BACK_LIMIT_MS} ms`);

    const limitShown = a.events.find((event) => event.kind === 'state' && event.at >= at && event.value.others[b.letter]?.hearsMe === false)?.at;
    times.push(`A's page showed the limit: ${_after(limitShown, at)}`);
    if (limitShown === undefined && leftAt === null) problems.push("A's page never showed the limit, and A did not leave voice");

    const playedTo = playedAt(a, b, at, to).at(-1);
    if (isJoin) times.push(`A's page played B: ${playedTo === undefined ? 'never' : `last ${_after(playedTo, at)}`}`);
    else {
      const mutedAt = between(a.samples, at, to).find(({ audio }) => audio[b.letter] === 'muted')?.at;
      times.push(`B's sound on A's page muted: ${_after(mutedAt, at)}`);
      if (!(mutedAt - at <= AT_ONCE_MS)) problems.push(`B's sound on A's page was not muted within ${AT_ONCE_MS} ms`);
    }
    if (playedTo !== undefined && (isJoin || playedTo - at > AT_ONCE_MS)) problems.push(`A's page played B until ${playedTo - at} ms`);

    if (isJoin) {
      for (const [listener, speaker] of [[b, a], [a, b]]) {
        const heard = receivedAt(listener, speaker, at, to);
        times.push(`${listener.letter} received ${speaker.letter}: ${_after(heard[0], at)}`);
        if (heard[0] < holdFrom) problems.push(`${listener.letter} received ${speaker.letter} before the hold`);
      }
    } else {
      const { heardTo, againAt, soundTo, isCounted } = _soundAfter(b, a, at, Math.max(at, pauses[0]?.from ?? at), to);
      const isLate = heardTo - at > FADE_LIMIT_MS;
      const isNew = soundTo - at > FADE_LIMIT_MS;
      const last = isCounted ? `the last new sound arrived ${soundTo === undefined ? 'before the press' : `after ${_seconds(soundTo - at)}`}` : 'but packet numbers for that time are missing';
      times.push(`B ${isLate && isCounted && !isNew ? 'played older sound of A' : 'heard A'} until ${_seconds(heardTo - at)}, ${last}`);
      if (isLate && !isCounted) problems.push(`B heard A until ${heardTo - at} ms, and packet numbers for that time are missing`);
      if (isNew) problems.push(`new sound of A arrived at B until ${soundTo - at} ms`);
      if (heardTo - at > OLDER_SOUND_LIMIT_MS) problems.push(`B heard A until ${heardTo - at} ms, longer than ${OLDER_SOUND_LIMIT_MS} ms`);
      if (againAt < holdFrom) problems.push(`B heard A again after ${againAt - at} ms`);

      // The app's own mute already keeps B's sound from A, so what still arrives there is only noted.
      const atA = _soundAfter(a, b, at, at, to);
      times.push(`B's sound arrived at A's browser until ${_seconds(atA.heardTo - at)}`);
    }
    for (const [listener, speaker] of [[b, a], [a, b]]) {
      const spills = _received(listener, speaker, isJoin ? at : holdFrom, to).filter(({ isSpill }) => isSpill);
      if (spills.length > 0) times.push(`not counted, single samples of ${speaker.letter} at ${listener.letter}: ${spills.map((spill) => `${spill.db} dB after ${spill.at - at} ms`).join(', ')}`);
      const holes = holesIn(listener, at, holdFrom);
      if (holes.length > 0) times.push(`before the hold no samples of ${listener.letter}: ${holes.map(({ from, ms }) => `${ms} ms from ${from - at} ms`).join(', ')}`);
    }
  }

  for (const [listener, speaker] of pairsOf(players).filter(([one, other]) => !_isApart(one, other))) {
    const last = silencesOf(listener, speaker, at, holdFrom, 100).at(-1);
    if (last && last.from + last.ms < holdFrom && leftAt === null) times.push(`${listener.letter} hears ${speaker.letter} since ${last.from + last.ms - at} ms`);
  }
  return { problems, received, times };
}
