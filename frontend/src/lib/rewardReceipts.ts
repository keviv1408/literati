export const receiptKeyPrefix = 'literati.reward.receipt.';
const guestSeenPrefix = 'literati.reward.guestSeen.';
const memorySeen = new Map<string, string>();
const memory = new Set<string>();
export function pendingReceipts() {
  const ids = new Set(memory);
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(receiptKeyPrefix)) ids.add(key.slice(receiptKeyPrefix.length));
  } catch {}
  return [...ids];
}
export function recordReceipt(receipt: string) {
  if (!receipt) return;
  try {
    localStorage.setItem(receiptKeyPrefix + receipt, '1');
  } catch {
    memory.add(receipt);
  }
  window.dispatchEvent(new Event('reward-progress'));
}
export function rememberGuestGift(id: string, receipt: string) {
  try {
    localStorage.setItem(guestSeenPrefix + id, receipt);
  } catch {
    memorySeen.set(id, receipt);
  }
}
export function guestGiftsSeen() {
  const seen = new Map(memorySeen);
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(guestSeenPrefix)) continue;
      const receipt = localStorage.getItem(key);
      if (receipt) seen.set(key.slice(guestSeenPrefix.length), receipt);
    }
  } catch {}
  return seen;
}
export function settleReceipts(ids: string[]) {
  for (const [reward, receipt] of guestGiftsSeen()) {
    if (!ids.includes(receipt)) continue;
    memorySeen.delete(reward);
    try {
      localStorage.removeItem(guestSeenPrefix + reward);
    } catch {}
  }
  for (const id of ids) {
    memory.delete(id);
    try {
      localStorage.removeItem(receiptKeyPrefix + id);
    } catch {}
  }
}
