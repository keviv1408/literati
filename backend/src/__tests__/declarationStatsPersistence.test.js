'use strict';

const express = require('express');
const request = require('supertest');
const statsRouter = require('../routes/stats');
const { generatedName } = require('../safety/names');

let mockProfileRow = null;

jest.mock('../db/supabase', () => ({
  getSupabaseClient: () => ({
    from: (table) => ({
      select: () => ({
        eq: (column, value) => ({
          maybeSingle: async () => ({
            data: value === mockProfileRow?.user_id ? {
              user_profiles: { id: { ...mockProfileRow.user_profiles, id: value } },
              user_stats: { user_id: mockProfileRow },
            }[table]?.[column] : null,
            error: null,
          }),
        }),
      }),
      update:  () => ({ eq: () => Promise.resolve({ error: null }) }),
      upsert:  () => Promise.resolve({ error: null }),
    }),
    auth: { getUser: async () => ({ data: null, error: new Error('mock') }) },
  }),
}));

describe('GET /api/stats/profile/:userId — declarationsAttempted ', () => {
  let app;

  beforeAll(() => {
    // Build a minimal Express app with just the stats router
    app = express();
    app.use(express.json());
    app.use('/api/stats', statsRouter);
  });

  afterEach(() => {
    mockProfileRow = null;
  });

  it('11. profile response includes declarationsAttempted field', async () => {
    mockProfileRow = {
      user_id:                 'uuid-abc',
      games_played:            10,
      games_completed:         8,
      wins:                    5,
      losses:                  3,
      declarations_correct:    6,
      declarations_incorrect:  2,
      declarations_attempted:  8,
      user_profiles:           { display_name: 'Alice', avatar_id: null },
    };

    const res = await request(app)
      .get('/api/stats/profile/uuid-abc')
      .expect(200);

    expect(res.body.profile).toEqual({
      displayName: generatedName('uuid-abc'), avatarId: null, wins: 5, losses: 3, gamesCompleted: 8, gamesPlayed: 10,
      declarationsCorrect: 6, declarationsIncorrect: 2, declarationsAttempted: 8, winRate: 0.63,
    });
    expect(res.body.profile).toHaveProperty('declarationsCorrect', 6);
    expect(res.body.profile).toHaveProperty('declarationsIncorrect', 2);
  });

  it('12. declarationsAttempted falls back to correct+incorrect when column is null', async () => {
    mockProfileRow = {
      user_id:                 'uuid-def',
      games_played:            4,
      games_completed:         4,
      wins:                    2,
      losses:                  2,
      declarations_correct:    3,
      declarations_incorrect:  1,
      declarations_attempted:  null, // pre-migration row — column added by migration 008
      user_profiles:           { display_name: 'Bob', avatar_id: null },
    };

    const res = await request(app)
      .get('/api/stats/profile/uuid-def')
      .expect(200);

    // fallback: 3 correct + 1 incorrect = 4 attempted
    expect(res.body.profile).toHaveProperty('declarationsAttempted', 4);
  });
});
