/**
 * Supabase browser client.
 *
 * Use this client in Client Components and browser-side code.
 * Web sessions use SSR cookies. The Android export persists its session in the app's WebView.
 *
 * Singleton pattern — one instance per browser tab.
 */

import { supabaseUrl, supabaseAnonKey } from './config';
import { createBrowserClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { isAndroidBuild } from '@/lib/appPaths';

let _client: ReturnType<typeof createBrowserClient> | null = null;

export function getSupabaseBrowserClient() {
  if (_client) return _client;

  _client = isAndroidBuild()
    ? createClient(supabaseUrl, supabaseAnonKey, { auth: { detectSessionInUrl: false } })
    : createBrowserClient(supabaseUrl, supabaseAnonKey);
  return _client;
}

/** Alias for convenience in hooks */
export const supabase = {
  get client() {
    return getSupabaseBrowserClient();
  },
};

/** Reset the singleton — used in unit tests */
export function _resetSupabaseClient() {
  _client = null;
}
