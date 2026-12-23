import { render } from '@testing-library/react';
import { useSelectedLayoutSegment } from 'next/navigation';
import TranslationProvider from '@/components/TranslationProvider';
import { i18n, LANGUAGE_STORAGE_KEY } from '@/lib/i18n';

jest.mock('next/navigation', () => ({ useSelectedLayoutSegment: jest.fn() }));

afterEach(() => {
  localStorage.removeItem(LANGUAGE_STORAGE_KEY);
  void i18n.changeLanguage('en');
});

it.each(['_not-found', '/_not-found'])('preserves the localized missing-page title for %s', segment => {
  jest.mocked(useSelectedLayoutSegment).mockReturnValue(segment);
  localStorage.setItem(LANGUAGE_STORAGE_KEY, 'fr');
  render(<TranslationProvider><div /></TranslationProvider>);
  expect(document.title).toBe('404 : cette page est introuvable.');
  expect(document.documentElement.lang).toBe('fr');
  expect(document.querySelector('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.fr.json');
});

it('gives the review page the title of a missing page', () => {
  jest.mocked(useSelectedLayoutSegment).mockReturnValue('moderation');
  render(<TranslationProvider><div /></TranslationProvider>);
  expect(document.title).toBe('404: This page could not be found.');
});
