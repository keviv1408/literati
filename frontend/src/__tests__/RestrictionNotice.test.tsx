import { act, render, screen } from '@testing-library/react';
import RestrictionNotice from '@/components/safety/RestrictionNotice';
import { i18n, LANGUAGES } from '@/lib/i18n';

const UNTIL = new Date(2026, 11, 30, 14, 5).getTime();
const KINDS = ['voice', 'lines', 'suspended'] as const;

afterEach(async () => { await act(async () => { await i18n.changeLanguage('en'); }); });

it.each([
  ['voice', 'Voice chat is off for you'],
  ['lines', 'Custom lines are off for you'],
  ['suspended', "You can't join rooms right now"],
] as const)('says what is off for %s, until when and whom to write to', (kind, title) => {
  const { rerender, container } = render(<RestrictionNotice kind={kind} until={UNTIL} />);
  expect(screen.getByRole('heading', { name: title })).toBeVisible();
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }).format(UNTIL);
  expect(container).toHaveTextContent(`This lasts until ${date}.`);
  expect(container).toHaveTextContent('We answer within 7 days.');
  expect(screen.getByRole('link')).toHaveAttribute('href', 'mailto:literati.support@gmail.com');
  rerender(<RestrictionNotice kind={kind} until={null} />);
  expect(container).toHaveTextContent('This lasts until we lift it.');
  // Not known yet, so it claims nothing about the end.
  rerender(<RestrictionNotice kind={kind} until={undefined} />);
  expect(container).not.toHaveTextContent('This lasts');
  expect(screen.getByRole('link')).toBeVisible();
});

it.each(LANGUAGES.flatMap(language => KINDS.map(kind => [language, kind] as const)))(
  'does not hint at a cause in %s for %s', async (language, kind) => {
    await act(async () => { await i18n.changeLanguage(language); });
    for (const until of [UNTIL, null, undefined]) {
      const { container, unmount } = render(<RestrictionNotice kind={kind} until={until} />);
      expect(container.textContent).not.toMatch(/report|signal|d[eé]nonc|denunc|reclam|queixa|報告|通報|苦情/i);
      expect(container.textContent).not.toMatch(/safety\.|\{\{/);
      if (until) expect(container).toHaveTextContent(new Intl.DateTimeFormat(language, { dateStyle: 'long', timeStyle: 'short' }).format(until).replace(/\s+/g, ' '));
      unmount();
    }
  });
