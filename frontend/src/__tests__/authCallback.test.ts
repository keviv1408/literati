/** @jest-environment node */
import { NextRequest } from 'next/server';
import { GET } from '@/app/auth/callback/route';

const mockExchange = jest.fn();
jest.mock('@/lib/supabase/server', () => ({
  getSupabaseServerClient: async () => ({ auth: { exchangeCodeForSession: mockExchange } }),
}));

describe('Sign-in callback', () => {
  beforeEach(() => mockExchange.mockReset());

  it('exchanges the code and redirects to the app on success', async () => {
    mockExchange.mockResolvedValue({ error: null });
    const result = await GET(new NextRequest('https://cards.example/auth/callback?code=sample'));
    expect(mockExchange).toHaveBeenCalledWith('sample');
    expect(result.headers.get('location')).toBe('/');
    expect(result.headers.get('cache-control')).toContain('no-store');
  });

  it.each([
    ['AB12CD', '/auth/return/AB12CD'],
    ['example.invalid', '/'],
  ])('only returns to a valid saved lobby code %s', async (room, destination) => {
    mockExchange.mockResolvedValue({ error: null });
    const result = await GET(new NextRequest('https://cards.example/auth/callback?code=sample', {
      headers: { Cookie: 'literati_signin_room=' + room },
    }));
    expect(result.headers.get('location')).toBe(destination);
    expect(result.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it.each(['', '?error=access_denied', '?code=used'])('offers a retry after an incomplete callback %s', async query => {
    mockExchange.mockResolvedValue({ error: { message: 'Code already used' } });
    const result = await GET(new NextRequest('https://cards.example/auth/callback' + query));
    expect(result.headers.get('location')).toBe('/?signin=failed');
  });
});
