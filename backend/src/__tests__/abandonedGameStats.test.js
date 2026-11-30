'use strict';

const { restoreGameState, markRoomAbandoned, markStaleGamesAbandoned } = require('../game/gameState');

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeSupabaseMock({
  updateError  = null,
  rpcData      = 0,
  rpcError     = null,
  rpcThrows    = false,
  updateThrows = false,
} = {}) {
  // The actual chain used by markRoomAbandoned is:
  //   supabase.from('rooms').update({ status: 'abandoned' })
  //           .eq('code', roomCode)
  //           .in('status', [...])
  const updateInFn = jest.fn().mockImplementation(
    updateThrows
      ? () => { throw new Error('DB connection lost'); }
      : () => Promise.resolve({ error: updateError })
  );
  const updateEqFn  = jest.fn().mockReturnValue({ in: updateInFn });
  const updateFn    = jest.fn().mockReturnValue({ eq: updateEqFn });
  const rpcFn       = jest.fn().mockImplementation(
    rpcThrows
      ? () => { throw new Error('RPC network error'); }
      : () => Promise.resolve({ data: rpcData, error: rpcError })
  );
  return {
    from: () => ({ update: updateFn }),
    rpc: rpcFn,
    _updateFn:    updateFn,
    _updateEqFn:  updateEqFn,
    _updateInFn:  updateInFn,
    _rpcFn:       rpcFn,
  };
}

// Tests 6–9: markRoomAbandoned
// ---------------------------------------------------------------------------

describe('markRoomAbandoned (AC 52)', () => {
  it('6. calls supabase update with status=abandoned for the correct room code', async () => {
    const sb = makeSupabaseMock();
    await markRoomAbandoned('ROOM01', sb);

    // Chain: .update({ status: 'abandoned' }).eq('code', roomCode).in('status', [...])
    expect(sb._updateFn).toHaveBeenCalledWith({ status: 'abandoned' });
    expect(sb._updateEqFn).toHaveBeenCalledWith('code', 'ROOM01');
    expect(sb._updateInFn).toHaveBeenCalledWith(
      'status',
      ['in_progress', 'starting', 'waiting']
    );
  });

  it('7. only touches rooms with status in_progress / starting / waiting', async () => {
    const sb = makeSupabaseMock();
    await markRoomAbandoned('ROOM02', sb);

    const [, statusValues] = sb._updateInFn.mock.calls[0];
    expect(statusValues).toEqual(['in_progress', 'starting', 'waiting']);
    // 'completed' and 'abandoned' are intentionally absent
    expect(statusValues).not.toContain('completed');
    expect(statusValues).not.toContain('abandoned');
  });

  it('propagates update and transport failures', async () => {
    await expect(markRoomAbandoned('ROOM03', makeSupabaseMock({ updateError: new Error('constraint violation') })))
      .rejects.toThrow('constraint violation');
    await expect(markRoomAbandoned('ROOM04', makeSupabaseMock({ updateThrows: true })))
      .rejects.toThrow('DB connection lost');
  });

  it('checkpoints an abandoned game through the ordered writer', async () => {
    const sb = makeSupabaseMock();
    const gs = restoreGameState({
      variant: 'remove_7s', playerCount: 6, status: 'active', players: [],
      hands: {}, declaredSuits: {}, scores: { team1: 0, team2: 0 }, moveHistory: [],
    }, 'ROOM05', 'room-id');
    gs.lastMove = 'All humans left';
    await markRoomAbandoned('ROOM05', sb, gs);
    expect(sb.rpc).toHaveBeenCalledWith('save_game_update', expect.objectContaining({
      p_status: 'abandoned', p_sequence: 1,
      p_checkpoint: expect.objectContaining({ status: 'abandoned', lastMove: 'All humans left' }),
    }));
  });
});

// ---------------------------------------------------------------------------
// Tests 10–14: markStaleGamesAbandoned
// ---------------------------------------------------------------------------

describe('markStaleGamesAbandoned (AC 52)', () => {
  it('10. calls mark_stale_games_abandoned RPC with a seconds-based interval string', async () => {
    const sb = makeSupabaseMock({ rpcData: 0 });
    await markStaleGamesAbandoned(sb, 3600000); // 1 hour

    expect(sb._rpcFn).toHaveBeenCalledWith('mark_stale_games_abandoned', {
      stale_after: '3600 seconds',
    });
  });

  it('11. converts staleAfterMs to seconds correctly', async () => {
    const sb = makeSupabaseMock({ rpcData: 0 });
    await markStaleGamesAbandoned(sb, 5400000); // 1.5 hours = 5400 seconds

    const [, args] = sb._rpcFn.mock.calls[0];
    expect(args.stale_after).toBe('5400 seconds');
  });

  it('12. logs how many rooms were swept when count > 0', async () => {
    const sb = makeSupabaseMock({ rpcData: 3 });
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    await markStaleGamesAbandoned(sb, 7200000);

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('3 stale waiting/starting/in_progress room(s) as abandoned')
    );
    logSpy.mockRestore();
  });

  it('13. does not throw when the RPC returns an error (non-fatal)', async () => {
    const sb = makeSupabaseMock({ rpcError: new Error('DB unreachable') });
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(markStaleGamesAbandoned(sb, 7200000)).resolves.toBeUndefined();
    warnSpy.mockRestore();
  });

  it('14. default staleAfterMs is 2 hours (7200 seconds)', async () => {
    const sb = makeSupabaseMock({ rpcData: 0 });
    // Call without providing staleAfterMs
    await markStaleGamesAbandoned(sb);

    const [, args] = sb._rpcFn.mock.calls[0];
    expect(args.stale_after).toBe('7200 seconds');
  });
});
