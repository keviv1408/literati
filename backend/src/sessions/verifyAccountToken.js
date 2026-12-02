'use strict';

async function verifyAccountToken(supabase, token) {
  const { data, error } = await supabase.auth.getUser(token);
  if (error) {
    const { status } = error;
    if (error.name === 'AuthRetryableFetchError' || status === 0 || status === 408 || status === 429 || status >= 500) {
      throw error;
    }
    return null;
  }
  return data?.user ?? null;
}

module.exports = { verifyAccountToken };
