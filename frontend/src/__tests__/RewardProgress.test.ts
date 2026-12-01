import { pendingReceipts, recordReceipt, settleReceipts } from '@/lib/rewardReceipts';
it('keeps distinct receipts across refreshes and removes only acknowledged finishes', () => {
  recordReceipt('one'); recordReceipt('two'); recordReceipt('one');
  expect(pendingReceipts().sort()).toEqual(['one','two']);
  settleReceipts(['one']);
  expect(pendingReceipts()).toEqual(['two']);
});
