import { act, fireEvent, render, screen } from '@testing-library/react';
import LanguageControl from '@/components/LanguageControl';
import TranslationProvider from '@/components/TranslationProvider';
import { restoreErrorLanguage, rememberPageLanguage } from '@/lib/errorLanguage';
import { i18n, LANGUAGE_STORAGE_KEY, restoreLanguage, selectLanguage, t } from '@/lib/i18n';
import { useAccountProfile } from '@/contexts/AccountContext';

let mockCatalog: 'ready' | 'missing' | 'stalled' = 'ready';

jest.unmock('@/lib/i18n');
jest.mock('next/navigation', () => ({ useSelectedLayoutSegment: () => null }));
jest.mock('@/contexts/AccountContext', () => ({
  useAccount: () => ({ loading: false }),
  useAccountProfile: jest.fn(() => null),
}));
jest.mock('@/locales/ja.json', () => {
  if (mockCatalog === 'missing') throw new Error('ChunkLoadError');
  // A thenable module that never answers keeps import() waiting, like a stalled download.
  if (mockCatalog === 'stalled') return { __esModule: true, then() {} };
  return jest.requireActual('@/locales/ja.json');
});

const shown: string[] = [];
const record = (language: string) => { shown.push(language); };
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

beforeEach(async () => {
  jest.useFakeTimers();
  jest.resetModules();
  mockCatalog = 'ready';
  jest.mocked(useAccountProfile).mockReturnValue(null);
  await i18n.changeLanguage('en');
  for (const language of ['ja', 'fr', 'es', 'pt-BR']) i18n.removeResourceBundle(language, 'translation');
  localStorage.clear();
  shown.length = 0;
  i18n.on('languageChanged', record);
});

afterEach(() => {
  i18n.off('languageChanged', record);
  document.documentElement.removeAttribute('data-language-pending');
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('switching language', () => {
  it('stays in the current language until the catalog is there', async () => {
    const switching = selectLanguage('ja');
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ja');
    expect(t('shared.player')).toBe('Player');
    await switching;
    expect(i18n.resolvedLanguage).toBe('ja');
    expect(t('shared.player')).toBe('プレイヤー');
  });

  it('shows only the last of two fast choices', async () => {
    await Promise.all([selectLanguage('ja'), selectLanguage('fr')]);
    expect(shown).toEqual(['fr']);
    await Promise.all([selectLanguage('es'), selectLanguage('en')]);
    expect(i18n.resolvedLanguage).toBe('en');
  });

  it('keeps the current language when the catalog is missing, and can try again', async () => {
    await selectLanguage('fr');
    mockCatalog = 'missing';
    await selectLanguage('ja');
    expect(i18n.resolvedLanguage).toBe('fr');
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ja');
    mockCatalog = 'ready';
    await restoreLanguage();
    expect(i18n.resolvedLanguage).toBe('ja');
  });

  it('keeps the crash screen in the page language while the device language is loading', async () => {
    await selectLanguage('fr');
    rememberPageLanguage('fr');
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'es');
    const device = restoreLanguage();
    restoreErrorLanguage();
    await device;
    expect(i18n.resolvedLanguage).toBe('fr');
  });

  it('holds the chosen option in the menu while its catalog loads, and lets go when it cannot load', async () => {
    render(<LanguageControl />);
    const menu = screen.getByRole('combobox');
    fireEvent.change(menu, { target: { value: 'fr' } });
    expect(menu).toHaveValue('fr');
    expect(i18n.resolvedLanguage).toBe('en');
    await flush();
    expect(menu).toHaveValue('fr');
    expect(menu).toHaveAccessibleName('Langue');
    mockCatalog = 'missing';
    fireEvent.change(menu, { target: { value: 'ja' } });
    expect(menu).toHaveValue('ja');
    await flush();
    expect(menu).toHaveValue('fr');
  });
});

it('starts loading the saved catalog with the page, without switching to it', async () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'ja');
  const fresh = jest.requireActual<typeof import('@/lib/i18n')>('@/lib/i18n');
  await flush();
  expect(fresh.i18n.hasResourceBundle('ja', 'translation')).toBe(true);
  expect(fresh.i18n.hasResourceBundle('fr', 'translation')).toBe(false);
  expect(fresh.i18n.resolvedLanguage).toBe('en');
});

describe('revealing the page', () => {
  const pending = () => document.documentElement.hasAttribute('data-language-pending');
  const page = () => <TranslationProvider><LanguageControl /></TranslationProvider>;

  function _open(saved: string | null) {
    if (saved) localStorage.setItem(LANGUAGE_STORAGE_KEY, saved);
    document.documentElement.setAttribute('data-language-pending', '');
    const labels: (string | null)[] = [];
    const remove = document.documentElement.removeAttribute.bind(document.documentElement);
    jest.spyOn(document.documentElement, 'removeAttribute').mockImplementation(name => {
      labels.push(document.querySelector('label span')?.textContent ?? null);
      remove(name);
    });
    return { ...render(page()), labels };
  }

  it('waits for the saved catalog and shows translated labels first', async () => {
    const { labels } = _open('ja');
    expect(pending()).toBe(true);
    await flush();
    expect(pending()).toBe(false);
    expect(new Set(labels)).toEqual(new Set(['言語']));
    expect(document.documentElement.lang).toBe('ja');
  });

  it('shows English when the saved catalog is missing', async () => {
    mockCatalog = 'missing';
    _open('ja');
    await flush();
    expect(pending()).toBe(false);
    expect(document.documentElement.lang).toBe('en');
    expect(screen.getByText('Language')).toBeInTheDocument();
  });

  it('shows English after a while when the saved catalog stalls', async () => {
    mockCatalog = 'stalled';
    _open('ja');
    await flush();
    expect(pending()).toBe(true);
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(pending()).toBe(false);
    expect(document.documentElement.lang).toBe('en');
  });

  it('prefers the account language, and never passes through the device language when it changes', async () => {
    const account = (default_language: 'ja' | 'fr' | null) => ({
      profile: { display_name: 'Ada', nickname_suggestion: null, avatar_id: null, default_language },
      failed: false, retry: jest.fn(), save: jest.fn(),
    });
    jest.mocked(useAccountProfile).mockReturnValue(account('ja'));
    const { labels, rerender, unmount } = _open('es');
    await flush();
    expect(new Set(labels)).toEqual(new Set(['言語']));
    jest.mocked(useAccountProfile).mockReturnValue(account('fr'));
    rerender(page());
    await flush();
    expect(shown).toEqual(['ja', 'fr']);
    jest.mocked(useAccountProfile).mockReturnValue(account(null));
    rerender(page());
    await flush();
    expect(shown).toEqual(['ja', 'fr', 'es']);
    unmount();
  });
});
