// Inlined by build-client.mjs. The Harness locale service is the single source
// of truth for plugin copy: the plugin registers its en/zh dictionaries and
// follows the global language without a plugin-specific override.
const localeListeners = new Set();
let harnessLocale;
const ownTranslation = (locale) => (key, params) => formatMessage(WEB_MESSAGES[locale][key] ?? key, params);
const ownTranslations = { en: ownTranslation("en"), zh: ownTranslation("zh") };

function automaticLocale() {
  const active = harnessLocale?.getSnapshot?.().active ?? harnessLocale?.getLocale?.().active;
  if (active) return harnessLocale.resolveText?.({ en: "en", zh: "zh" }) ?? resolveLocale("auto", active);
  const browser = window.navigator;
  const language = document.documentElement?.lang;
  return language ? resolveLocale("auto", language) : resolveLocale("auto", browser?.languages, browser?.language);
}

let compactLocale = { language: automaticLocale() };
compactLocale.t = ownTranslations[compactLocale.language];

function readCompactLocale() {
  return compactLocale;
}

function subscribeCompactLocale(listener) {
  localeListeners.add(listener);
  return () => localeListeners.delete(listener);
}

function useCompactLocale() {
  return React.useSyncExternalStore(subscribeCompactLocale, readCompactLocale, readCompactLocale);
}

function publishCompactLocale() {
  const language = automaticLocale();
  compactLocale = {
    language,
    t: harnessLocale?.bind ? harnessLocale.bind(PACKAGE) : ownTranslations[language]
  };
  for (const listener of localeListeners) listener();
}

function followHarnessLocale(service) {
  harnessLocale = service;
  const unregister = service.register(PACKAGE, WEB_MESSAGES);
  const unsubscribe = service.subscribe(() => publishCompactLocale());
  publishCompactLocale();
  return () => {
    unsubscribe();
    unregister();
    harnessLocale = undefined;
    publishCompactLocale();
  };
}
