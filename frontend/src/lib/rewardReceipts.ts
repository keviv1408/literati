const prefix = 'literati.reward.receipt.';
const memory = new Set<string>();
export function pendingReceipts() {
  const ids = new Set(memory);
  try {
    for (const key of Object.keys(localStorage))
      if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
  } catch {}
  return [...ids];
}
export function recordReceipt(receipt: string) {
  if (!receipt) return;
  try {
    localStorage.setItem(prefix + receipt, '1');
  } catch {
    memory.add(receipt);
  }
  window.dispatchEvent(new Event('reward-progress'));
}
export function settleReceipts(ids: string[]) {
  for (const id of ids) {
    memory.delete(id);
    try {
      localStorage.removeItem(prefix + id);
    } catch {}
  }
}
