import "@testing-library/jest-dom";

// Loaded catalogs switch at once, so only the loading tests have to wait for one.
jest.mock("@/lib/i18n", () => {
  const actual = jest.requireActual("@/lib/i18n");
  for (const language of ["ja", "fr", "es", "pt-BR"]) {
    actual.i18n.addResourceBundle(language, "translation", jest.requireActual(`@/locales/${language}.json`));
  }
  return actual;
});
