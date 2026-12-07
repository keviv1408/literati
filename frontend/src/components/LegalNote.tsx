import Translate from './Translate';

export default function LegalNote() {
  return <p className="text-xs text-paper-muted">
    <Translate i18nKey="entryLegal.note" components={{
      terms: <a className="underline" href="/terms.html" hrefLang="en" />,
      privacy: <a className="underline" href="/privacy.html" hrefLang="en" />,
    }} />
  </p>;
}
