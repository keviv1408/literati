import { t } from './i18n';

export function supportMail(path: string, roomCode?: string | null): string {
  const subject = roomCode && /^[A-Z0-9]{6}$/i.test(roomCode) ? `Literati problem (${roomCode})` : 'Literati problem';
  const body = t('support.mailBody', { path: path.split(/[?#]/, 1)[0] });
  return `mailto:literati.support@gmail.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
