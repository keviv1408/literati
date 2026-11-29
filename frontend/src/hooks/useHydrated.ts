import { useSyncExternalStore } from 'react';

const _subscribe = () => () => {};

export function useHydrated() {
  return useSyncExternalStore(_subscribe, () => true, () => false);
}
