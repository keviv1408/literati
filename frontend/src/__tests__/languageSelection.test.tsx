import { fireEvent, render, screen } from '@testing-library/react';
import LanguageControl from '@/components/LanguageControl';
import { i18n, LANGUAGE_STORAGE_KEY, restoreLanguage, selectLanguage, t } from '@/lib/i18n';
import { useLanguage } from '@/hooks/useLanguage';

const languages = [
  ['en', 'English', 'Player'],
  ['ja', '日本語', 'プレイヤー'],
  ['fr', 'Français', 'Joueur'],
  ['es', 'Español', 'Jugador'],
  ['pt-BR', 'Português (Brasil)', 'Jogador'],
] as const;

function LanguagePreview() {
  const language = useLanguage();
  return <><LanguageControl /><output>{language}: {t('shared.player')}</output></>;
}

afterEach(() => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  void i18n.changeLanguage('en');
});

it('offers all five languages and updates the active label and content immediately', () => {
  render(<LanguagePreview />);
  const select = screen.getByRole('combobox');
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(languages.map(([, label]) => label));
  for (const [language, label, player] of languages) {
    fireEvent.change(select, { target: { value: language } });
    expect(select).toHaveValue(language);
    expect(screen.getByRole('option', { name: label })).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(`${language}: ${player}`);
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe(language);
  }
});

it.each(languages)('restores %s after a new page or connection starts', (language, _label, player) => {
  selectLanguage(language);
  void i18n.changeLanguage('en');
  restoreLanguage();
  expect(i18n.resolvedLanguage).toBe(language);
  expect(t('shared.player')).toBe(player);
});

it('restores English for an unsupported saved preference and retains English fallback', () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'unsupported');
  restoreLanguage();
  expect(i18n.resolvedLanguage).toBe('en');
  expect(i18n.options.fallbackLng).toEqual(['en']);
  expect(i18n.getFixedT('unsupported')('shared.player')).toBe('Player');
});
