const express = require('express');
const { requireAuth, requireRegisteredUser } = require('../middleware/auth');
const { getSupabaseClient } = require('../db/supabase');
const { getRewardProgress } = require('../services/rewards');

const router = express.Router();
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

async function _markSeen(db, owner, ids) {
  const { error } = await db.from('reward_reveals').upsert(
    ids.map(reward_id => ({ account_id: owner, reward_id })),
    { onConflict: 'account_id,reward_id', ignoreDuplicates: true },
  );
  if (error) throw error;
}

router.get('/catalog', async (_req, res, next) => {
  try {
    const { data, error } = await getSupabaseClient()
      .from('reward_catalog')
      .select('id,kind,games')
      .order('games');
    if (error) throw error;
    res.json(data);
  } catch (error) {
    next(error);
  }
});
router.get('/guest', requireAuth, async (req, res, next) => {
  if (!req.user.isGuest) return res.sendStatus(403);
  try {
    const { data, error } = await getSupabaseClient()
      .from('reward_finishes')
      .select('receipt,match_generation')
      .eq('seat_player_id', req.user.sessionId)
      .is('redeemed_by', null)
      .not('receipt', 'is', null);
    if (error) throw error;
    res.set('Cache-Control', 'no-store').json(data);
  } catch (error) {
    next(error);
  }
});
router.use(requireRegisteredUser);
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.get('/me', async (req, res, next) => {
  try {
    res.json(await getRewardProgress(getSupabaseClient(), req.user.id));
  } catch (error) {
    next(error);
  }
});
router.post('/claim', async (req, res, next) => {
  const { receipts, seen = {} } = req.body || {};
  if (
    !Array.isArray(receipts) ||
    receipts.length > 200 ||
    !receipts.every((id) => typeof id === 'string' && uuid.test(id)) ||
    !seen || typeof seen !== 'object' || Array.isArray(seen) ||
    !Object.values(seen).every(receipt => receipts.includes(receipt))
  )
    return res.sendStatus(400);
  try {
    const db = getSupabaseClient();
    const { data, error } = await db.rpc('claim_reward_finishes', { account_id: req.user.id, receipts });
    if (error) throw error;
    const progress = await getRewardProgress(db, req.user.id);
    const handled = progress.unseen.filter(id => Object.hasOwn(seen, id));
    if (handled.length) {
      const { data: redeemed, error: receiptError } = await db.from('reward_finishes')
        .select('receipt').eq('redeemed_by', req.user.id).in('receipt', handled.map(id => seen[id]));
      if (receiptError) throw receiptError;
      const receiptsForAccount = new Set(redeemed.map(row => row.receipt));
      const reveals = handled.filter(id => receiptsForAccount.has(seen[id]));
      if (reveals.length) {
        await _markSeen(db, req.user.id, reveals);
        progress.unseen = progress.unseen.filter(id => !reveals.includes(id));
      }
    }
    res.json({ ...data[0], progress });
  } catch (error) {
    next(error);
  }
});
router.patch('/equipment', async (req, res, next) => {
  const { deckId, avatarId } = req.body || {};
  const changes = {};
  if (typeof deckId === 'string') changes.deck_id = deckId;
  if (typeof avatarId === 'string') {
    const { rematchRoundId } = req.body;
    if (rematchRoundId != null && (typeof rematchRoundId !== 'string' || !uuid.test(rematchRoundId))) return res.sendStatus(400);
    changes.avatar_id = avatarId;
    changes.avatar_equip_round = rematchRoundId ?? null;
  }
  if (!Object.keys(changes).length) return res.sendStatus(400);
  try {
    const db = getSupabaseClient();
    const { error } = await db
      .from('user_profiles')
      .update(changes)
      .eq('id', req.user.id)
      .select('id')
      .single();
    if (error?.code === '23514') return res.sendStatus(403);
    if (error) throw error;
    res.json(await getRewardProgress(db, req.user.id));
  } catch (error) {
    next(error);
  }
});
router.post('/seen/:id', async (req, res, next) => {
  try {
    const db = getSupabaseClient();
    const { id } = req.params;
    const progress = await getRewardProgress(db, req.user.id);
    if (!progress.owned.includes(id)) return res.sendStatus(403);
    await _markSeen(db, req.user.id, [id]);
    res.json({ ids: [id] });
  } catch (error) {
    next(error);
  }
});
router.post('/seen', async (req, res, next) => {
  try {
    const { data, error } = await getSupabaseClient().rpc('consume_reward_reveals', { owner: req.user.id });
    if (error) throw error;
    res.json({ ids: data });
  } catch (error) {
    next(error);
  }
});
module.exports = router;
