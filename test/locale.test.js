import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { formatMessage, resolveLocale } from "../lib/locale.js";
import { nativeMessages } from "../lib/native-messages.js";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("locale resolution follows explicit Harness language, then hints, then Chinese", () => {
  assert.equal(resolveLocale("zh", "en-US"), "zh");
  assert.equal(resolveLocale("en", "zh-Hans-CN"), "en");
  assert.equal(resolveLocale("auto", "zh-Hans-CN"), "zh");
  assert.equal(resolveLocale("auto", "ru,en;q=0.6,ZH-cn;q=0.8"), "zh");
  assert.equal(resolveLocale("auto", "zh;q=0,en;q=0.2"), "en");
  assert.equal(resolveLocale("auto", ["ru", "zh-TW", "en-US"]), "zh");
  assert.equal(resolveLocale("auto", "ru"), "zh");
  assert.equal(resolveLocale("auto"), "zh");
});

const placeholders = (template) => [...new Set(template.match(/\{\w+\}/g) ?? [])].sort();

for (const [name, en, zh] of [
  ["Web", json("../lib/locale-web/en.json"), json("../lib/locale-web/zh.json")],
  ["Native", nativeMessages.en, nativeMessages.zh]
]) {
  test(`${name} catalogs have identical keys and interpolation parameters`, () => {
    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    for (const [key, value] of Object.entries(en)) {
      assert.ok(value.trim() && zh[key].trim(), `missing copy for ${key}`);
      assert.deepEqual(placeholders(value), placeholders(zh[key]), key);
    }
  });
}

test("interpolation does not reinterpret text supplied by providers or model names", () => {
  assert.equal(formatMessage("Test {model}: {detail}", { model: "A/B", detail: "{model} $&" }), "Test A/B: {model} $&");
});

test("bundle metadata titles match the localized settings heading", () => {
  for (const locale of ["en", "zh"]) {
    const { meta } = json(`../locale/${locale}.json`);
    assert.equal(meta.title, json(`../lib/locale-web/${locale}.json`).title);
    assert.ok(meta.description.length > 0);
  }
});

test("locale/ contains only language-id filenames accepted by DSH metadata", () => {
  // DSH treats every JSON in locale/ as a language pack and rejects names like
  // web.en.json. Web copy belongs in lib/locale-web/ instead.
  for (const entry of readdirSync(new URL("../locale/", import.meta.url))) {
    if (!entry.endsWith(".json")) continue;
    assert.match(entry.slice(0, -5), /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u, entry);
  }
});
