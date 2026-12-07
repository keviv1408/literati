const {
  generateRoomCode,
  generateInviteCode,
} = require('../utils/roomCode');

describe('generateRoomCode', () => {
  it('returns a 6-character string', () => {
    const code = generateRoomCode();
    expect(code).toHaveLength(6);
  });

  it('contains only allowed characters', () => {
    const ALLOWED = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]+$/;
    for (let i = 0; i < 100; i++) {
      expect(generateRoomCode()).toMatch(ALLOWED);
    }
  });

  it('generates different codes on successive calls', () => {
    const codes = new Set();
    for (let i = 0; i < 20; i++) {
      codes.add(generateRoomCode());
    }
    // With 31^6 ≈ 887 million possibilities, 20 calls should always yield
    // at least 19 unique codes.
    expect(codes.size).toBeGreaterThanOrEqual(19);
  });
});

// ── generateInviteCode ─────────────────────────────────────────────────────────

describe('generateInviteCode', () => {
  it('returns a 16-character string', () => {
    const code = generateInviteCode();
    expect(code).toHaveLength(16);
  });

  it('contains only uppercase hex characters', () => {
    for (let i = 0; i < 50; i++) {
      expect(generateInviteCode()).toMatch(/^[0-9A-F]{16}$/);
    }
  });

  it('generates unique values on successive calls', () => {
    const codes = new Set();
    for (let i = 0; i < 20; i++) {
      codes.add(generateInviteCode());
    }
    // 64-bit entropy: extremely unlikely to see a collision in 20 calls
    expect(codes.size).toBe(20);
  });
});
