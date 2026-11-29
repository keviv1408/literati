const { accountDisplayName } = require('./accountDisplayName');

async function getAccountProfile(supabase, userId, fallback) {
  try {
    const { data } = await supabase.from('user_profiles')
      .select('display_name, avatar_id').eq('id', userId).maybeSingle();
    if (data?.display_name) return { displayName: data.display_name, avatarId: data.avatar_id };
  } catch {
    // Existing accounts can still play when profile storage is unavailable.
  }
  return fallback;
}

function getSocketProfile(supabase, user) {
  return getAccountProfile(supabase, user.id, {
    displayName: accountDisplayName(user),
    avatarId: user.user_metadata?.avatar_id ?? null,
  });
}

module.exports = { getAccountProfile, getSocketProfile };
