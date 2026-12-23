import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explain, gapsOf, holesIn, judge } from './measure.mjs';

const AT = 100_000;
const HOLD = AT + 3_000;
const END = AT + 7_000;
const LEFT = 'left';
const LETTERS = ['A', 'B', 'C'];
const range = (from, to, step) => Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => from + i * step);
const isIn = (at, [from, to]) => at >= AT + from && at < AT + to;

/**
 * Three players from 5 s before AT to END. With `isBlocked`, A presses Block at AT and everything goes well.
 * Each of these changes one thing: `sample`, `row` and `state` get one entry, its time and its player.
 */
function call({ isBlocked = false, sample = (it) => it, row = (it) => it, state = (it) => it } = {}) {
  const counts = {};
  return LETTERS.map((letter) => {
    const others = LETTERS.filter((other) => other !== letter);
    const _hears = (other, at) => {
      if (!isBlocked) return true;
      if (letter === 'B' && other === 'A') return at < AT + 250;
      if (letter === 'A' && other === 'B') return at < AT + 1_500;
      return other !== 'A' || !isIn(at, [250, 1_900]);
    };
    const _isMuted = (other, at) => isBlocked && letter === 'A' && other === 'B' && at >= AT + 50;
    const samples = range(AT - 5_000, END, 50).map((at) => sample({
      at, clock: at / 1000,
      got: Object.fromEntries(others.map((other) => [other, _hears(other, at) ? -26 : -200])),
      played: Object.fromEntries(others.map((other) => [other, _hears(other, at) && !_isMuted(other, at) ? -26 : -200])),
      audio: Object.fromEntries(others.map((other) => [other, _isMuted(other, at) ? 'muted' : 'playing'])),
    }, at, letter)).filter(Boolean);
    const stats = range(AT - 5_000, END, 100).map((at) => row({
      at, sent: (at - AT + 5_000) * 4, links: [], out: [],
      tracks: Object.fromEntries(others.map((other) => {
        const count = counts[letter + other] ??= { packets: 0, bytes: 0, lost: 0, concealed: 0 };
        if (_hears(other, at)) Object.assign(count, { packets: count.packets + 5, bytes: count.bytes + 400 });
        return [other, { ...count }];
      })),
    }, at, letter)).filter(Boolean);
    const _look = (mic, hearsMe) => ({ mic, others: Object.fromEntries(others.map((other) => [other, { hearsMe: other !== 'B' || hearsMe }])) });
    const states = [[AT - 5_000, 'playable', true], ...(isBlocked && letter === 'A' ? [[AT + 50, 'off', true], [AT + 1_800, 'playable', false]] : [])];
    const events = states.map(([at, mic, hearsMe]) => state({ at, kind: 'state', value: _look(mic, hearsMe) }, letter)).filter(Boolean);
    return { letter, samples, stats, events, visits: [{ from: AT - 5_000, to: null }] };
  });
}

const _judge = (players, more) => judge(players, { at: AT, holdFrom: HOLD, to: END, leftVoice: LEFT, ...more });
const BLOCK = { isBlocked: true };
/** Whether this is `speaker`'s sound at `listener`. */
const _silent = (it, speaker, name = 'got') => ({ ...it, [name]: { ...it[name], [speaker]: -200 } });

test('a good call passes, with and without a block', () => {
  assert.deepEqual(_judge(call()).problems, []);
  const block = _judge(call(BLOCK), { apart: true });
  assert.deepEqual(block.problems, []);
  assert.match(block.times.join(), /B heard A until 0.20 s, the last new sound arrived after 0.20 s,B's sound arrived at A's browser until 1.45 s/);
});

test('a block without a pause of the mic, or without the limit, fails', () => {
  const noPause = call({ ...BLOCK, state: (it) => ({ ...it, value: { ...it.value, mic: 'playable' } }) });
  assert.match(_judge(noPause, { apart: true }).problems.join(), /mic did not go off/);
  const noCallObject = call({ ...BLOCK, state: () => null });
  assert.match(_judge(noCallObject, { apart: true }).problems.join(), /mic did not go off.*never showed the limit/);
  const latePause = call({ ...BLOCK, state: (it) => ({ ...it, at: it.at === AT + 50 ? AT + 600 : it.at }) });
  assert.match(_judge(latePause, { apart: true }).problems.join(), /mic did not go off/);
});

test('packets of a mic that is off do not count as sound', () => {
  const _quietPackets = (it, at) => {
    const since = Math.max(0, Math.min(at, AT + 2_000) - (AT + 100)) / 100;
    return { ...it, tracks: { ...it.tracks, A: { packets: 260 + since * 5, bytes: (Math.min(at, AT + 100) - AT + 5_000) * 4 + since * 15, lost: 0, concealed: 0 } } };
  };
  const players = call({ ...BLOCK, row: (it, at, letter) => (letter === 'B' ? _quietPackets(it, at) : it) });
  assert.match(_judge(players, { apart: true }).times.join(), /the last new sound arrived after 0.10 s/);
});

test('B may play older sound of A for up to 2 s, and new sound for up to 1 s', () => {
  const _heardTo = (ms, row) => call({ ...BLOCK, row, sample: (it, at, letter) => (letter === 'B' && isIn(at, [0, ms]) ? { ...it, got: { ...it.got, A: -26 } } : it) });
  const _problems = (players) => _judge(players, { apart: true }).problems.join();
  const older = _judge(_heardTo(1_250), { apart: true });
  assert.deepEqual(older.problems, []);
  assert.match(older.times.join(), /B played older sound of A until 1.20 s, the last new sound arrived after 0.20 s/);

  const _soundTo = (ms) => (it, at, letter) => (letter === 'B' ? { ...it, tracks: { ...it.tracks, A: { ...it.tracks.A, bytes: Math.min(at - AT, ms) * 4 + 20_000 } } } : it);
  assert.equal(_problems(_heardTo(1_450, _soundTo(1_300))), 'new sound of A arrived at B until 1300 ms');
  assert.equal(_problems(_heardTo(250, _soundTo(1_300))), 'new sound of A arrived at B until 1300 ms');
  assert.equal(_problems(_heardTo(2_350)), 'B heard A until 2300 ms, longer than 2000 ms');

  const noNumbers = (it, at, letter) => (letter === 'B' && isIn(at, [500, 1_000]) ? { ...it, tracks: {} } : it);
  assert.match(_problems(_heardTo(1_250, noNumbers)), /packet numbers for that time are missing/);
  const players = _heardTo(1_250);
  players[1].samples = players[1].samples.filter(({ at }) => !isIn(at, [500, 800]));
  assert.match(_problems(players), /packet numbers for that time are missing/);
});

test('a block that does not mute B at once fails', () => {
  const late = call({ ...BLOCK, sample: (it, at, letter) => (letter === 'A' && at < AT + 800 ? { ...it, audio: { ...it.audio, B: 'playing' } } : it) });
  assert.match(_judge(late, { apart: true }).problems.join(), /was not muted within 500 ms/);
});

test('A and B are silent only under -60 dB', () => {
  const _faint = (from, to) => call({ ...BLOCK, sample: (it, at, letter) => (letter === 'B' && isIn(at, [from, to]) ? { ...it, got: { ...it.got, A: -58 } } : it) });
  assert.match(_judge(_faint(4_000, 4_100), { apart: true }).problems.join(), /B receives A/);
  assert.match(_judge(_faint(2_000, 2_100), { apart: true }).problems.join(), /B heard A again after 2000 ms/);
  const single = _judge(_faint(4_000, 4_050), { apart: true });
  assert.deepEqual(single.problems, []);
  assert.match(single.times.join(), /not counted, single samples of A at B: -58 dB after 4000 ms/);
});

test('sound that arrives but is not played is not heard', () => {
  for (const how of ['muted', 'paused']) {
    const players = call({ sample: (it, at, letter) => (letter === 'A' && at >= AT ? { ..._silent(it, 'B', 'played'), audio: { ...it.audio, B: how } } : it) });
    assert.match(_judge(players).problems.join(), /A does not hear B/);
    const [gap] = gapsOf(players, [], END);
    assert.match(explain(gap, players, { router: [], outside: [] }), new RegExp(`the app: .*\\(${how}\\)`));
  }
});

test('missing samples and a sound clock that stands still fail the case', () => {
  const missing = call({ sample: (it, at, letter) => (letter === 'B' && isIn(at, [4_000, 4_300]) ? null : it) });
  assert.match(_judge(missing).problems.join(), /no samples of B for 350 ms from 3950 ms/);
  const stopped = call({ sample: (it, at, letter) => (letter === 'C' && isIn(at, [4_000, 5_000]) ? { ...it, clock: 1 } : it) });
  assert.match(_judge(stopped).problems.join(), /no samples of C for 1000 ms/);
  assert.equal(holesIn(call()[0], HOLD, END).length, 0);
});

test('a dropout leaves the verdict alone until it lasts half of the hold', () => {
  const _gap = (ms) => call({ sample: (it, at, letter) => (letter === 'C' && isIn(at, [4_000, 4_000 + ms]) ? _silent(_silent(it, 'A'), 'A', 'played') : it) });
  assert.deepEqual(_judge(_gap(1_000)).problems, []);
  assert.deepEqual(gapsOf(_gap(1_000), [], END).map(({ listener, speaker, from, ms }) => [listener.letter, speaker.letter, from - AT, ms]), [['C', 'A', 4_000, 1_000]]);
  assert.deepEqual(gapsOf(_gap(250), [], END), []);
  assert.match(_judge(_gap(2_000)).problems.join(), /C does not hear A/);
});

test('gaps leave out what the block does, and keep a mic that comes back without sound', () => {
  assert.deepEqual(gapsOf(call(BLOCK), [{ from: AT, to: null }], END), []);
  const players = call({ ...BLOCK, sample: (it, at, letter) => (letter === 'C' && isIn(at, [250, 5_000]) ? _silent(_silent(it, 'A'), 'A', 'played') : it) });
  assert.deepEqual(gapsOf(players, [{ from: AT, to: null }], END).map(({ from, ms }) => [from - AT, ms]), [[2_800, 2_200]]);
});

test('each cause of a gap has its own numbers', () => {
  const [from, to] = [4_000, 5_000];
  const _explain = ({ silent = () => true, row, rowBefore = (it) => it, rowAfter = (it) => it, isDown = () => false }) => {
    const frozen = {};
    const players = call({
      sample: (it, at, letter) => (isIn(at, [from, to]) ? Object.keys(it.got).filter((other) => silent(letter, other)).reduce((all, other) => _silent(_silent(all, other), other, 'played'), it) : it),
      row: (it, at, letter) => {
        if (!isIn(at, [from, to])) return at < AT + to ? rowBefore(it) : rowAfter(it);
        frozen[letter] ??= structuredClone(it);
        return row({ it, first: frozen[letter], at, letter });
      },
    });
    const pings = Object.fromEntries(['router', 'outside'].map((name) => [name, range(AT - 5_000, END, 200).filter((at) => !(isIn(at, [from, to]) && isDown(name)))]));
    return explain(gapsOf(players, [], END)[0], players, pings);
  };
  const noPackets = ({ it, first }) => ({ ...it, tracks: first.tracks });
  assert.match(_explain({ row: noPackets, isDown: () => true }), /^the local network/);
  assert.match(_explain({ row: noPackets, isDown: (name) => name === 'outside' }), /^the internet connection/);
  assert.match(_explain({ row: noPackets }), /^Daily or the way to it.*on 6 of 6 tracks/);
  const _onlyAHearsNoB = (listener, speaker) => listener + speaker === 'AB';
  const onlyBOfA = ({ it, first, letter }) => (letter === 'A' ? { ...it, tracks: { ...it.tracks, B: first.tracks.B } } : it);
  assert.match(_explain({ silent: _onlyAHearsNoB, row: onlyBOfA }), /^Daily or the way to it.*on 1 of 6 tracks/);
  assert.match(_explain({ silent: _onlyAHearsNoB, row: onlyBOfA, isDown: () => true }), /^not clear/);
  const _madeUp = (it, ms, lost = 0) => ({ ...it, tracks: Object.fromEntries(Object.entries(it.tracks).map(([other, count]) => [other, { ...count, concealed: ms * 48, lost }])) });
  assert.match(_explain({ row: ({ it, at }) => _madeUp(it, at - AT - from), rowAfter: (it) => _madeUp(it, to - from) }), /^this Mac.*made-up sound 1000 ms/);
  assert.match(_explain({ row: ({ it, at }) => _madeUp(it, at - AT - from, 20), rowAfter: (it) => _madeUp(it, to - from, 20) }), /^packets got lost on the way.*20 packets lost.*made-up sound 1000 ms/);
  assert.match(_explain({ row: ({ it }) => it }), /^not clear/);
  assert.match(_explain({ row: ({ it, first }) => ({ ...it, sent: first.sent, tracks: first.tracks }) }), /^the speaker's browser/);

  const _noRowsOf = (player) => ({ it, letter }) => (letter === player ? null : it);
  assert.match(_explain({ silent: _onlyAHearsNoB, row: _noRowsOf('A') }), /^not clear, because packet numbers of A's browser are missing/);
  assert.match(_explain({ silent: _onlyAHearsNoB, row: _noRowsOf('B') }), /^not clear, because numbers of B's browser are missing/);
  for (const more of [{}, { sent: 0 }]) {
    assert.match(_explain({ row: noPackets, rowBefore: (it) => ({ ...it, ...more, tracks: {} }) }), /^not clear, because packet numbers of A's browser are missing/);
  }
});
