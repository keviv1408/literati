import { expect, type APIRequestContext, type BrowserContext } from '@playwright/test';
import { randomBytes, randomUUID } from 'node:crypto';
import { RULES_VERSION } from '../../../backend/src/safety/rules';
import { checkText } from '../../../backend/src/safety/textRules';
import { BACKEND_URL, FRONTEND_URL } from '../../soak/lib/limits';

/**
 * Accounts on a real local Supabase. To run a spec that needs them:
 * 1. Start a local Supabase with the migrations that backend/test/run-database-tests.sh applies: all but 002_create_user_profiles.sql
 *    and 003_oauth_auto_profile.sql.
 * 2. Start the backend and the frontend on it. Give the backend no DAILY_*, RESEND_* or ELEVENLABS_* keys, or it contacts them.
 * 3. In e2e: SAFETY_SUPABASE_URL=<its address> SAFETY_SUPABASE_KEY=<its service key> npx playwright test player-safety-accounts
 *
 * Each run sends 4 reports. The backend takes 30 an hour from one address and keeps the count in memory, so restart it after 7 runs.
 *
 * Every run leaves its own accounts (accounts-spec-<uuid>@example.test) in the database, with their moderators rows, rooms,
 * saved games, reports, restrictions, log rows and monthly usage rows.
 */
const { SAFETY_SUPABASE_URL: DATABASE_URL, SAFETY_SUPABASE_KEY: KEY } = process.env;
/** Where the app reads players' data. The listener needs these addresses. */
export const DATA_ADDRESSES = [`${BACKEND_URL}/api/`, `${DATABASE_URL}/rest/v1/`, `${DATABASE_URL}/auth/v1/`];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

export const isLocal = (url: URL) => LOCAL_HOSTS.includes(url.hostname);
export const hasLocalSupabase = Boolean(DATABASE_URL && KEY);
if (hasLocalSupabase && !isLocal(new URL(DATABASE_URL!))) throw new Error('SAFETY_SUPABASE_URL must be on this computer');

export interface Account { id: string; name: string; token: string; session: object }

/** Sends one request to the local Supabase as the service role. */
export async function callDatabase(request: APIRequestContext, method: string, path: string, data?: unknown, headers = {}) {
  const response = await request.fetch(`${DATABASE_URL}${path}`, {
    method, data, headers: { apikey: KEY!, Authorization: `Bearer ${KEY}`, ...headers },
  });
  expect(response.ok(), `${method} ${path.split('?')[0]}: ${response.status()} ${await response.text()}`).toBe(true);
  return response.json().catch(() => null);
}

/** Sends one request to the backend, with an account's token or without one. */
export function callServer(request: APIRequestContext, method: string, path: string, account?: Account, data?: object) {
  return request.fetch(`${BACKEND_URL}${path}`, { method, data, headers: account && { Authorization: `Bearer ${account.token}` } });
}

/** A signed-in adult who has agreed to the rules. */
export async function makeAccount(request: APIRequestContext, firstName: string): Promise<Account> {
  let name: string;
  do name = `${firstName} ${1000 + randomBytes(2).readUInt16BE() % 9000}`; while (checkText(name));
  const login = { email: `accounts-spec-${randomUUID()}@example.test`, password: randomUUID() };
  const { id } = await callDatabase(request, 'POST', '/auth/v1/admin/users', { ...login, email_confirm: true });
  // Writing the name also confirms it, so the app does not ask for one.
  await callDatabase(request, 'PATCH', `/rest/v1/user_profiles?id=eq.${id}`, { display_name: name, default_language: 'en' });
  const session = await callDatabase(request, 'POST', '/auth/v1/token?grant_type=password', login);
  const account = { id, name, token: session.access_token, session };
  const agreed = await callServer(request, 'POST', '/api/safety/agree', account, { ageGroup: 'adult', rulesVersion: RULES_VERSION });
  expect(await agreed.json()).toMatchObject({ ageGroup: 'adult', needs: null });
  return account;
}

/** Puts the session where the app keeps it. A long one is split, as @supabase/ssr does. */
export async function signIn(context: BrowserContext, { session }: Account) {
  const name = `sb-${new URL(DATABASE_URL!).hostname.split('.')[0]}-auth-token`;
  const parts = `base64-${Buffer.from(JSON.stringify(session)).toString('base64url')}`.match(/.{1,3180}/g)!;
  await context.addCookies(parts.map((value, i) => ({ name: parts.length > 1 ? `${name}.${i}` : name, value, url: FRONTEND_URL })));
}

/** A quiet tone of this many seconds, small enough for the storage. */
export function recording(seconds: number): Buffer {
  const rate = 8000;
  const samples = Buffer.from(Array.from({ length: rate * seconds }, (_, i) => 128 + Math.round(8 * Math.sin(2 * Math.PI * 440 * i / rate))));
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + samples.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples.length, 40);
  return Buffer.concat([header, samples]);
}

/** Saves a custom line and its recording, as if this player had made it this month, and gives them the frog who says it. */
export async function saveLine(request: APIRequestContext, { id }: Account, text: string, seconds: number) {
  const lineId = randomUUID();
  const path = `${id}/${lineId}.wav`;
  const line = { user_id: id, outcome: 'denied', slot: 0, text, avatar_id: 'avatar-3', audio_path: path };
  await callDatabase(request, 'PATCH', `/rest/v1/user_profiles?id=eq.${id}`, { avatar_id: line.avatar_id });
  await callDatabase(request, 'POST', `/storage/v1/object/custom-taunts/${path}`, recording(seconds), { 'Content-Type': 'audio/wav' });
  await callDatabase(request, 'POST', '/rest/v1/user_taunts', line);
  await callDatabase(request, 'POST', '/rest/v1/user_avatar_taunts', line);
  await callDatabase(request, 'POST', '/rest/v1/user_taunt_monthly_usage', { user_id: id, generation_count: 1 });
  return { lineId, text, audioUrl: `${DATABASE_URL}/storage/v1/object/public/custom-taunts/${path}` };
}
