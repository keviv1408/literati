async function getRewardProgress(db, owner) {
  const { data, error } = await db.rpc('reward_progress', { owner });
  if (error || !data) throw error || new Error('Missing reward progress');
  return data;
}

async function ownsSly(db, owner) {
  try {
    return (await getRewardProgress(db, owner)).owned.includes('avatar-13');
  } catch {
    return false;
  }
}
module.exports = { getRewardProgress, ownsSly };
