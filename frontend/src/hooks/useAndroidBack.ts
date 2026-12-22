import { App } from '@capacitor/app';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Closes what lies on top, as Escape does on a keyboard, and says whether there was anything. */
function _closeTopLayer(): boolean {
  // The dialog that opened last holds the focus, wherever it stands in the page.
  const dialog = document.activeElement?.closest<HTMLDialogElement>('dialog[open]')
    ?? [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].pop();
  const menu = (dialog ?? document).querySelector('[aria-expanded="true"]');
  const escape = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true });
  const untouched = (menu ?? document.activeElement ?? document).dispatchEvent(escape);
  if (menu || !untouched) return true;
  if (!dialog) return false;
  // A made-up Escape does not close a dialog by itself.
  if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
  return true;
}

/** The system Back button or gesture: close what is open, then one page back, then out of the app. */
export function useAndroidBack() {
  const router = useRouter();
  useEffect(() => {
    const listener = App.addListener('backButton', ({ canGoBack }) => {
      if (_closeTopLayer()) return;
      const query = new URLSearchParams(window.location.search);
      // Home can have a finished game behind it in the history.
      if (window.location.pathname === '/' && !query.get('room') && !query.get('game')) void App.minimizeApp();
      else if (canGoBack) window.history.back();
      else router.replace('/');
    });
    return () => { void listener.then(handle => handle.remove()); };
  }, [router]);
}
