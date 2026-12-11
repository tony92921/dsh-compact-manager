// Inlined by build-client.mjs. The locale service owns global auto detection;
// an explicit plugin preference uses the same dictionaries without changing it.
const localeListeners = new Set();
let harnessLocale;
let localeGeneration = 0;
let localeLoad;
const ownTranslation = (locale) => (key, params) => formatMessage(WEB_MESSAGES[locale][key] ?? key, params);
const ownTranslations = { en: ownTranslation("en"), zh: ownTranslation("zh") };

function automaticLocale() {
  const active = harnessLocale?.getSnapshot?.().active ?? harnessLocale?.getLocale?.().active;
  if (active) return harnessLocale.resolveText?.({ en: "en", zh: "zh" }) ?? resolveLocale("auto", active);
  const browser = window.navigator;
  const language = document.documentElement?.lang;
  return language ? resolveLocale("auto", language) : resolveLocale("auto", browser?.languages, browser?.language);
}

let compactLocale = { preference: "auto", language: automaticLocale(), loading: false, pending: null, saved: false, loadError: null, error: null };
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

function publishCompactLocale(patch = {}) {
  const next = { ...compactLocale, ...patch };
  next.language = resolveLocale(next.preference, automaticLocale());
  next.t = next.preference === "auto" && harnessLocale?.bind
    ? harnessLocale.bind(PACKAGE)
    : ownTranslations[next.language];
  compactLocale = next;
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

function adoptCompactLocale(preference, generation) {
  if (generation !== localeGeneration || compactLocale.pending || !LOCALE_PREFERENCES.includes(preference)) return;
  if (preference !== compactLocale.preference || compactLocale.loading || compactLocale.loadError) {
    publishCompactLocale({ preference, loading: false, loadError: null });
  }
}

async function loadCompactLocale(signal) {
  const generation = localeGeneration;
  publishCompactLocale({ loading: true, loadError: null });
  try {
    const { locale } = await api("?preferences=1", undefined, signal);
    if (!LOCALE_PREFERENCES.includes(locale)) throw new CompactApiError("languageNotConfirmed");
    if (!signal?.aborted) adoptCompactLocale(locale, generation);
  } catch (error) {
    if (!signal?.aborted && generation === localeGeneration && compactLocale.loading) {
      publishCompactLocale({ loading: false, loadError: compactErrorCopy(error) });
    }
  }
}

function activateCompactLocale() {
  const abort = new AbortController();
  localeLoad = abort;
  void loadCompactLocale(abort.signal);
  return () => {
    abort.abort();
    localeLoad = undefined;
    localeGeneration++;
    publishCompactLocale({ preference: "auto", loading: false, pending: null, saved: false, loadError: null, error: null });
  };
}

async function saveCompactLocale(preference) {
  if (compactLocale.pending || !LOCALE_PREFERENCES.includes(preference)) return;
  const generation = ++localeGeneration;
  publishCompactLocale({ pending: preference, loading: false, saved: false, loadError: null, error: null });
  try {
    const result = await api("", { action: "locale", locale: preference }, localeLoad?.signal);
    if (generation !== localeGeneration) return;
    if (result?.config?.locale !== preference) throw new CompactApiError("languageNotConfirmed");
    localeGeneration++;
    publishCompactLocale({ preference, pending: null, saved: true });
  } catch (error) {
    if (generation === localeGeneration) {
      localeGeneration++;
      publishCompactLocale({ pending: null, error: compactErrorCopy(error) });
    }
  }
}

function LanguagePicker() {
  const { preference, loading, pending, saved, loadError, error, t } = useCompactLocale();
  const id = React.useId();
  return h("div", { className: "dsh-ledger-row" },
    h("div", { className: "dsh-ledger-row-head" },
      h("label", { className: "dsh-ledger-row-label", htmlFor: id }, t("language")),
      h("select", {
        id,
        className: "dsh-ledger-select",
        "aria-describedby": id + "-description",
        value: pending ?? preference,
        "aria-disabled": loading || pending != null,
        onChange: (event) => {
          if (!loading && !pending) void saveCompactLocale(event.target.value);
        }
      },
        h("option", { value: "auto" }, t("languageAuto")),
        h("option", { value: "en", lang: "en" }, "English"),
        h("option", { value: "zh", lang: "zh-CN" }, "简体中文")
      )
    ),
    h("p", { className: "dsh-ledger-muted", id: id + "-description" }, t("languageDescription")),
    h("div", { className: "dsh-ledger-note dsh-ledger-language-status", role: "status" },
      loading ? t("languageLoading") : pending ? t("languageSaving") : saved ? t("languageSaved") : ""),
    error || loadError ? h("div", { className: "dsh-ledger-note", "data-error": true, role: "alert" },
      t(error ? "languageSaveFailed" : "languageLoadFailed", { detail: renderCompactCopy(t, error ?? loadError) })) : null,
    loadError ? h("button", {
      type: "button", className: "dsh-ledger-btn dsh-ledger-language-retry",
      onClick: () => { void loadCompactLocale(localeLoad?.signal); }
    }, t("retry")) : null
  );
}
