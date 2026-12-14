/** Persisted preferences accepted by the Host and by the language picker. */
export const LOCALE_PREFERENCES = Object.freeze(["auto", "en", "zh"]);

/** Resolve supported primary subtags, optionally in an Accept-Language list. */
export function matchLocale(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const locale = matchLocale(item);
      if (locale) return locale;
    }
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  return value.split(",").map((item) => {
    const [tag, ...params] = item.trim().toLowerCase().split(";");
    const quality = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    const q = quality === undefined ? 1 : Number(quality.slice(2));
    const locale = /^(en|zh)(?:[-_][a-z\d]+)*$/.exec(tag.trim())?.[1];
    return { locale, q };
  }).filter(({ locale, q }) => locale && q > 0 && q <= 1)
    .sort((a, b) => b.q - a.q)[0]?.locale;
}

export function resolveLocale(preference, ...hints) {
  if (preference === "en" || preference === "zh") return preference;
  for (const hint of hints) {
    const locale = matchLocale(hint);
    if (locale) return locale;
  }
  return "en";
}

export function formatMessage(template, params) {
  return typeof template === "string" && params
    ? template.replace(/\{(\w+)\}/g, (token, key) => Object.hasOwn(params, key) ? String(params[key]) : token)
    : template;
}
