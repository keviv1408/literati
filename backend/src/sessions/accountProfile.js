const { ownsRewardAvatar, isRewardAvatar } = require('../services/rewards');
const { isPlainText } = require('./plainText');

const accountIdPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function getAccountProfile(supabase, userId, fallback) {
  try {
    const { data } = await supabase.from('user_profiles')
      .select('display_name, avatar_id').eq('id', userId).maybeSingle();
    if (data?.display_name && isPlainText(data.display_name)) {
      const locked = isRewardAvatar(data.avatar_id) && !await ownsRewardAvatar(supabase, userId, data.avatar_id);
      return { displayName: data.display_name, avatarId: locked ? null : data.avatar_id };
    }
  } catch {
    // Existing accounts can still play when profile storage is unavailable.
  }
  return isRewardAvatar(fallback.avatarId) ? { ...fallback, avatarId: null } : fallback;
}

function getSocketProfile(supabase, user) {
  return getAccountProfile(supabase, user.id, {
    displayName: 'Player',
    avatarId: user.user_metadata?.avatar_id ?? null,
  });
}

/** An ilike pattern for exactly this name, whatever its case. Null when no account can have it. */
function accountNamePattern(username) {
  const name = username.trim();
  // PostgREST reads * as a wildcard, and it cannot be escaped.
  return name && !name.includes('*') ? name.replace(/[\\%_]/g, '\\$&') : null;
}

async function getPublicSeatNames(supabase, players) {
  // An account keeps its UUID when a bot takes over its seat.
  const ids = players.filter(p => !p.isGuest && accountIdPattern.test(p.playerId)).map(p => p.playerId);
  const names = new Map(ids.map(id => [id, 'Player']));
  if (ids.length) {
    const { data, error } = await supabase.from('user_profiles').select('id, display_name').in('id', ids);
    if (error) throw error;
    for (const row of data ?? []) if (isPlainText(row.display_name)) names.set(row.id, row.display_name);
  }
  return names;
}

module.exports = { getAccountProfile, getSocketProfile, accountNamePattern, getPublicSeatNames };
