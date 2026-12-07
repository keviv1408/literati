/**
 * Room code utilities for Literature game rooms.
 *
 * Room codes are 6-character uppercase alphanumeric strings (excluding easily
 * confused characters like 0/O and 1/I/L) to give ~1.6 billion combinations
 * while remaining easy for players to type or share verbally.
 *
 * Also provides:
 *   generateInviteCode()      — 16-char hex token for player invite links
 */

const crypto = require('crypto');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;

/**
 * Generates a single random room code.
 * @returns {string} 6-character uppercase alphanumeric code
 */
function generateRoomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return code;
}

/**
 * Generates a cryptographically secure player invite code.
 *
 * 8 random bytes encoded as a 16-character uppercase hex string.
 * Provides 64 bits of entropy — collision-resistant for typical game volumes.
 *
 * @returns {string} 16-character uppercase hex string (e.g. "A3F2C91E7B046D52")
 */
function generateInviteCode() {
  return crypto.randomBytes(8).toString('hex').toUpperCase();
}

module.exports = {
  generateRoomCode,
  generateInviteCode,
};
