'use strict';

const { readRoomWithStartRecovery, _claimRoomStart, _cancelWaitingRoom, isRoomHost, hostColumns, storedHostId } = require('../rooms/roomHost');

const { setGame, deleteGame } = require('../game/gameStore');

describe('starting status recovery', () => {
  it.each([
    ['opening', null, null, 'waiting'],
    ['completed round', 'round-1', 'completed', 'completed'],
    ['committed deal', 'round-2', 'active', 'in_progress'],
    ['other deal', 'round-1', 'active', 'waiting'],
  ])('reconciles an expired claim against the saved %s', async (_, generation, status, expected) => {
    const state = status && { status, hands: { p1: ['1_s'] } };
    const original = { id: 'room', status: 'starting', game_start_id: 'round-2', game_generation: generation,
      game_state: state, updated_at: new Date(Date.now() - 61_000).toISOString() };
    const read = jest.fn().mockResolvedValueOnce({ data: original }).mockResolvedValueOnce({ data: { status: expected } });
    const db = { from: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: original }), update: jest.fn().mockReturnThis() };
    expect((await readRoomWithStartRecovery(db, read)).data.status).toBe(expected);
    expect(db.update).toHaveBeenCalledWith(expect.objectContaining({ status: expected, game_start_id: null }));
    expect(db.eq).toHaveBeenCalledWith('game_start_id', 'round-2');
    if (expected === 'completed') {
      expect(db.update.mock.calls[0][0].game_state).toMatchObject({ ...state, rematchWindow: {
        roundId: expect.any(String), expiresAt: expect.any(Number),
      } });
    }
  });

  it('leaves a fresh opening claim with its writer', async () => {
    const claim = { id: 'room', status: 'starting', game_start_id: 'round', updated_at: new Date().toISOString() };
    const db = { from: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), eq: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ data: claim }), update: jest.fn() };
    expect((await readRoomWithStartRecovery(db, async () => ({ data: claim }))).data).toEqual(claim);
    expect(db.update).not.toHaveBeenCalled();
  });

  it.each(['waiting', 'completed'])('claims a legacy %s room without dropping its start guards', async status => {
    const run = {
      eq: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn()
        .mockResolvedValueOnce({ error: { code: '42703', message: 'column rooms.voice_enabled does not exist' } })
        .mockResolvedValueOnce({ data: { code: 'ABCDEF', memory_hints_enabled: true } }),
    };
    const db = { from: jest.fn().mockReturnThis(), update: jest.fn().mockReturnValue(run) };
    const result = await _claimRoomStart(db, 'ABCDEF', status, 'host_user_id', 'host');
    expect(result.voice_enabled).toBeUndefined();
    expect(result.memory_hints_enabled).toBe(true);
    expect(run.select.mock.calls).toEqual([['code, memory_hints_enabled, voice_enabled'], ['code, memory_hints_enabled']]);
    const guards = [['code', 'ABCDEF'], ['status', status]];
    if (status === 'waiting') guards.push(['is_matchmaking', false]);
    guards.push(['host_user_id', 'host']);
    expect(run.eq.mock.calls).toEqual([...guards, ...guards]);
    expect(db.update.mock.calls[0]).toEqual(db.update.mock.calls[1]);
  });

  it.each([
    { code: '42703', message: 'column rooms.memory_hints_enabled does not exist' },
    { code: '42501', message: 'permission denied for column voice_enabled' },
  ])('preserves unrelated database errors at game start', async error => {
    const write = {
      eq: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockResolvedValue({ error }),
    };
    const db = { from: () => ({ update: () => write }) };
    await expect(_claimRoomStart(db, 'ABCDEF', 'waiting')).rejects.toBe(error);
    expect(write.select).toHaveBeenCalledTimes(1);
  });

  it.each(['waiting', 'completed'])('restores %s after the database commits but its response is lost', async previousStatus => {
    const write = {
      eq: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(),
      maybeSingle: jest.fn().mockRejectedValue(new Error('lost response')),
    };
    const db = { from: jest.fn().mockReturnThis(), update: jest.fn().mockReturnValue(write) };
    await expect(_claimRoomStart(db, 'ABCDEF', previousStatus)).rejects.toThrow('lost response');
    expect(db.update.mock.calls).toEqual([[{ status: 'starting', game_start_id: expect.any(String) }], [{ status: previousStatus, game_start_id: null }]])
    expect(write.eq).toHaveBeenCalledWith('game_start_id', db.update.mock.calls[0][0].game_start_id);
    expect(write.eq).toHaveBeenCalledWith('status', 'starting');
  });

  it.each([
    ['start', false], ['abandon', false], ['start', true], ['abandon', true],
  ])('recovers for %s after both writes lose responses (rollback committed: %s)', async (action, rollbackCommitted) => {
    jest.useFakeTimers();
    let status = 'waiting';
    let calls = 0;
    const db = { from: () => ({
      update: ({ status: next }) => {
        const filters = {};
        const chain = {
          eq(key, value) { filters[key] = [value]; return chain; },
          in(key, values) { filters[key] = values; return chain; },
          select() { return chain; },
          async maybeSingle() {
            calls++;
            if (calls === 2 && !rollbackCommitted) throw new Error('rollback offline');
            const matches = filters.status.includes(status);
            if (matches) status = next;
            if (calls <= 2) throw new Error('lost response');
            return { data: matches ? { code: 'ABCDEF' } : null, error: null };
          },
          then(resolve, reject) { return chain.maybeSingle().then(resolve, reject); },
        };
        return chain;
      },
    }) };
    try {
      await expect(_claimRoomStart(db, 'ABCDEF', 'waiting', 'host_user_id', 'owner')).rejects.toThrow('lost response');
      expect(status).toBe(rollbackCommitted ? 'waiting' : 'starting');
      if (!rollbackCommitted) await jest.advanceTimersByTimeAsync(1000);
      expect(status).toBe('waiting');
      const claimed = action === 'start'
        ? await _claimRoomStart(db, 'ABCDEF', 'waiting', 'host_user_id', 'owner')
        : await _cancelWaitingRoom(db, 'ABCDEF', 'host_user_id', 'owner');
      expect(claimed).toEqual(action === 'start' ? { code: 'ABCDEF', game_start_id: expect.any(String) } : true);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(status).toBe(action === 'start' ? 'starting' : 'cancelled');
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves an already dealt game alone on a failed competing request', async () => {
    const db = { from: jest.fn().mockReturnThis(), update: jest.fn(() => { throw new Error('lost response'); }) };
    setGame('ABCDEF', { status: 'active' });
    try {
      await expect(_claimRoomStart(db, 'ABCDEF', 'waiting')).rejects.toThrow('lost response');
      expect(db.update).toHaveBeenCalledTimes(1);
    } finally {
      deleteGame('ABCDEF');
    }
  });
});

describe('isRoomHost', () => {
  it('is true for the registered host', () => {
    expect(isRoomHost({ host_user_id: 'u', host_guest_id: null }, 'u')).toBe(true);
  });

  it('is true for the guest host', () => {
    expect(isRoomHost({ host_user_id: null, host_guest_id: 'g' }, 'g')).toBe(true);
  });

  it('is false for a different id', () => {
    expect(isRoomHost({ host_user_id: 'u', host_guest_id: null }, 'other')).toBe(false);
    expect(isRoomHost({ host_user_id: null, host_guest_id: 'g' }, 'other')).toBe(false);
  });

  it.each([null, undefined, ''])('is false for %p even when both columns are null', (playerId) => {
    expect(isRoomHost({ host_user_id: null, host_guest_id: null }, playerId)).toBe(false);
  });
});

describe('hostColumns', () => {
  it('puts a guest in host_guest_id', () => {
    expect(hostColumns('g', true)).toEqual({ host_user_id: null, host_guest_id: 'g' });
  });

  it('puts a registered user in host_user_id', () => {
    expect(hostColumns('u', false)).toEqual({ host_user_id: 'u', host_guest_id: null });
  });
});

describe('storedHostId', () => {
  it('returns host_user_id when set', () => {
    expect(storedHostId({ host_user_id: 'u', host_guest_id: null })).toBe('u');
  });

  it('returns host_guest_id when set', () => {
    expect(storedHostId({ host_user_id: null, host_guest_id: 'g' })).toBe('g');
  });

  it('returns null when neither is set', () => {
    expect(storedHostId({ host_user_id: null, host_guest_id: null })).toBeNull();
  });
});
