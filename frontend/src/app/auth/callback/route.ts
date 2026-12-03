import type { NextRequest } from 'next/server';
import { SIGN_IN_ROOM_COOKIE } from '@/lib/signInReturn';
import { getSupabaseServerClient } from '@/lib/supabase/server';

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  let signedIn = false;
  if (code && !url.searchParams.has('error')) {
    try {
      const supabase = await getSupabaseServerClient();
      const { error } = await supabase.auth.exchangeCodeForSession(code);
      signedIn = !error;
    } catch {
      signedIn = false;
    }
  }

  const room = request.cookies.get(SIGN_IN_ROOM_COOKIE)?.value;
  const destination = room && /^[A-Z0-9]{6}$/.test(room) ? `/auth/return/${room}` : '/';
  return new Response(null, {
    status: 303,
    headers: {
      Location: signedIn ? destination : destination + '?signin=failed',
      'Cache-Control': 'private, no-store',
      'Set-Cookie': `${SIGN_IN_ROOM_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`,
    },
  });
}
