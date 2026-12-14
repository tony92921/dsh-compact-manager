/**
 * The dsh-go native bridge.
 *
 * The native UI cannot host a node inside its own context popup, so the two manual
 * buttons live in a panel behind one composer action. That panel is a JSON view the
 * App renders with its own widgets — which means a wrong field name does not throw
 * here, it silently draws a grey placeholder on a phone nobody is looking at. These
 * tests therefore check the manifest, the view tree and the effect shapes against
 * the protocol rather than against this plugin's own opinion of them.
 *
 * Protocol: docs/plugins/{slots,actions,components}.md in ccch1mneyyy/dsh-Go.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { attachNative } from "../lib/native.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

/** The bits of the host the panel reaches for. */
function fakeHost(overrides = {}) {
  const settings = {
    mode: "rescue",
    confirmFold: true,
    replaceDefault: false,
    engine: "auto",
    locale: "auto",
    ...(overrides.settings || {})
  };
  const calls = [];
  const localeWrites = [];
  const host = {
    settings: {
      get: () => settings,
      getLocale: () => settings.locale === "auto" ? "en" : settings.locale,
      async setLocale(locale) {
        localeWrites.push(locale);
        await overrides.persistLocale?.(locale);
        settings.locale = locale;
      }
    },
    controller: {
      chooseFor: (_live, engine) => engine ?? (settings.replaceDefault ? "ledger" : "saviour"),
      // The panel reads the measured before/after off the live job, exactly as the
      // web footer does; undefined until a run has both numbers.
      job: () => ({ view: overrides.jobView })
    },
    ctx: {
      agents: {
        get(sessionId) {
          if (sessionId === "unknown") return undefined;
          return {
            session: { id: sessionId },
            runMaintenance: async (fn) => fn(new AbortController().signal)
          };
        }
      }
    },
    runCompaction: async ({ agent, engine, locale }) => {
      calls.push({ sessionId: agent.session.id, engine, locale });
      const text = locale === "zh"
        ? "已压缩 12 条历史（约 4.2k tokens）· 引擎：deepseek-chat"
        : "Compacted 12 history entries (about 4.2k tokens) · Engine: deepseek-chat";
      return { kind: "success", text, summarySeq: 99 };
    }
  };
  return { host, calls, localeWrites, settings, ...overrides.extra };
}

/** The action table a panel registered, so a test can press a button. */
function actionsOf(panels, id) {
  return panels.get(id).actions;
}

/** A `dshGo` service that records what the plugin registered. */
function fakeService() {
  const panels = new Map();
  const handlers = new Map();
  const refreshes = [];
  return {
    panels,
    handlers,
    refreshes,
    service: {
      panel(id, definition) {
        panels.set(id, definition);
      },
      on(id, handler) {
        handlers.set(id, handler);
      },
      refresh(id, scope) {
        refreshes.push({ id, scope });
      }
    }
  };
}

test("the manifest declares one composer action and one panel", () => {
  // Top level, not manifest.dsh.dshGo: the bridge reads pkgJson.dshGo, and nesting
  // it under `dsh` (where bundle and client live) makes it invisible to the app.
  const go = manifest.dshGo;
  assert.ok(go, "package.json must carry a dshGo manifest");
  assert.equal(go.v, 1, "protocol version 1");

  // composer.actions caps at 2 entries per plugin; one is what this design needs.
  const actions = go.contributes["composer.actions"];
  assert.equal(actions.length, 1);
  assert.equal(actions[0].id, "compact");
  // Label limit for composer.actions is 10 characters, measured on the longer
  // language so neither locale can overflow.
  for (const text of Object.values(actions[0].label)) {
    assert.ok(text.length <= 10, `label ${text} exceeds 10 chars`);
  }

  const panels = go.contributes.panels;
  assert.equal(panels.length, 1);
  // Ids must be unique across every slot of one plugin, so the panel cannot reuse
  // the action id: the bridge rejects the whole manifest with duplicate-id.
  assert.equal(panels[0].id, "compact-panel");
  assert.notEqual(panels[0].id, actions[0].id, "panel and action ids must differ");
  for (const text of Object.values(panels[0].title)) {
    assert.ok(text.length <= 16, `panel title ${text} exceeds 16 chars`);
  }
  // Only the session tab. Declaring `chat.panel` would put this panel inside the
  // App's own 「插件」 capsule (chat_plugins_sheet.dart collects every chat.panel
  // panel there), so the composer would show two entries leading to one panel.
  // The compact capsule opens the panel on its own: OpenEffect resolves `panel:<id>`
  // against the plugin's panel list and ignores placement.
  assert.deepEqual(panels[0].placement, ["session.tab"]);
  assert.ok(!panels[0].placement.includes("chat.panel"));

  // The manifest carries no `wants`: the buttons need neither the draft nor the
  // clipboard, and asking would prompt the user for a permission never used.
  assert.equal(go.wants, undefined);

  // Whole manifest budget is 16 KiB.
  assert.ok(Buffer.byteLength(JSON.stringify(go), "utf8") <= 16 * 1024);
});

test("the action opens the panel rather than compacting directly", () => {
  const { host } = fakeHost();
  const { service, handlers } = fakeService();
  attachNative(service, host);

  assert.deepEqual([...handlers.keys()], ["compact"]);
  const effect = handlers.get("compact")({ sessionId: "s1" });
  assert.deepEqual(effect, { open: "panel:compact-panel" });
});

test("the panel view is a legal component tree", () => {
  const { host } = fakeHost();
  const { service, panels } = fakeService();
  attachNative(service, host);

  const view = panels.get("compact-panel").view({ sessionId: "s1" });
  assert.equal(view.type, "stack");
  assert.ok(typeof view.title === "string" && view.title.length <= 24);
  assert.ok(Array.isArray(view.children) && view.children.length > 0);

  // Only component types from the v1 catalogue may appear; an unknown one draws a
  // grey placeholder on the device with no error anywhere visible.
  const allowed = new Set(["stack", "row", "text", "callout", "steps", "compare", "metric", "chart", "progress", "list", "keyValue", "table", "actions", "image"]);
  for (const child of view.children) {
    assert.ok(allowed.has(child.type), `unknown component ${child.type}`);
  }

  // `actions` allows at most 4 items and at most one primary.
  for (const child of view.children.filter((c) => c.type === "actions")) {
    assert.ok(child.items.length >= 1 && child.items.length <= 4);
    assert.ok(child.items.filter((i) => i.style === "primary").length <= 1);
    for (const item of child.items) {
      assert.match(item.action, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/, "action id grammar");
      assert.ok(typeof item.label === "string" && item.label.length <= 10 + 5, "labels stay short");
    }
  }

  // keyValue is capped at 24 items and every row is a [name, value] pair.
  const kv = view.children.find((c) => c.type === "keyValue");
  assert.ok(kv && kv.items.length <= 24);
  for (const row of kv.items) {
    assert.ok(Array.isArray(row) && row.length === 2);
    assert.equal(typeof row[0], "string");
    assert.equal(typeof row[1], "string");
  }

  // The tree must survive the bridge's JSON round-trip, which drops undefined and
  // rejects non-finite numbers; anything lost here would be lost on the wire.
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
});

test("both choices run the shared compaction body and report the result", async () => {
  const { host, calls } = fakeHost();
  const { service, panels, refreshes } = fakeService();
  attachNative(service, host);

  const actions = panels.get("compact-panel").actions;
  assert.deepEqual(Object.keys(actions).sort(), ["fold", "locale-auto", "locale-en", "locale-zh", "model"]);

  for (const [id, engine, label] of [
    ["model", undefined, "Compacting…"], ["fold", "ledger", "Folding history…"]
  ]) {
    calls.length = 0;
    const effect = actions[id]({ sessionId: "s1" });
    // Long work must be deferred: the bridge caps a handler at 3 s and a
    // compaction routinely takes longer.
    assert.ok(effect.pending, `${id} must return a deferred effect`);
    assert.equal(effect.pending.label, label);
    assert.ok(effect.pending.timeoutMs <= 60_000);
    assert.equal(typeof effect.result, "function");

    const running = effect.result(new AbortController().signal);
    const during = panels.get("compact-panel").view({ sessionId: "s1" });
    assert.deepEqual(during.children.find((child) => child.type === "callout"),
      { type: "callout", tone: "info", text: label });
    for (const child of during.children.filter((child) => child.type === "actions")) {
      assert.ok(child.items.every((item) => item.label.length <= 15), "running labels stay short");
    }

    const outcome = await running;
    assert.equal(outcome.toast, "Compaction complete");
    assert.equal(outcome.refresh, true);
    assert.deepEqual(calls, [{ sessionId: "s1", engine, locale: "en" }], `${id} must run one compaction`);
  }

  // Refresh is pushed before and after each run so the panel shows progress.
  assert.ok(refreshes.length >= 4);
  assert.ok(refreshes.every((r) => r.id === "compact-panel" && r.scope.sessionId === "s1"));
});

test("the panel shows the last outcome instead of losing it", async () => {
  const { host } = fakeHost({ settings: { locale: "zh" } });
  const { service, panels } = fakeService();
  attachNative(service, host);

  // Before anything runs there is no callout, only the choices and the settings.
  const before = panels.get("compact-panel").view({ sessionId: "s1" });
  assert.equal(before.children.filter((c) => c.type === "callout").length, 0);

  const outcome = await panels.get("compact-panel").actions.model({ sessionId: "s1" }).result(new AbortController().signal);
  assert.equal(outcome.toast, "压缩完成");

  const after = panels.get("compact-panel").view({ sessionId: "s1" });
  const callout = after.children.find((c) => c.type === "callout");
  assert.ok(callout, "the result must stay on the panel");
  assert.equal(callout.tone, "good");
  assert.match(callout.text, /已压缩/);

  // Outcomes are per session: another conversation must not inherit this one.
  const other = panels.get("compact-panel").view({ sessionId: "s2" });
  assert.equal(other.children.filter((c) => c.type === "callout").length, 0);
});

test("a failure is reported as a bad callout, not thrown into the bridge", async () => {
  const { host } = fakeHost({ settings: { locale: "zh" } });
  const detail = "压缩救援等待用户选择重试或取消。";
  host.runCompaction = async () => ({ kind: "error", text: detail });
  const { service, panels } = fakeService();
  attachNative(service, host);

  const outcome = await panels.get("compact-panel").actions.model({ sessionId: "s1" }).result(new AbortController().signal);
  // Errors go back as a toast; the panel keeps the detailed line.
  assert.ok(outcome.toast.length <= 40, "toast is capped at 40 chars");
  assert.equal(outcome.toast, "压缩失败，请查看详情。");
  const callout = panels.get("compact-panel").view({ sessionId: "s1" }).children.find((c) => c.type === "callout");
  assert.equal(callout.tone, "bad");
  assert.equal(callout.text, detail);
});

test("a thrown error from the controller still lands in the panel", async () => {
  const { host } = fakeHost();
  const detail = "network exploded after waiting for the upstream provider";
  host.runCompaction = async () => { throw new Error(detail); };
  const { service, panels } = fakeService();
  attachNative(service, host);

  const outcome = await panels.get("compact-panel").actions.fold({ sessionId: "s1" }).result(new AbortController().signal);
  assert.equal(outcome.toast, "Compaction failed. See details.");
  const callout = panels.get("compact-panel").view({ sessionId: "s1" }).children.find((c) => c.type === "callout");
  assert.equal(callout.tone, "bad");
  assert.equal(callout.text, detail, "the full external error must remain in the panel");
});

test("a session with no agent degrades to a message", async () => {
  const { host, calls } = fakeHost();
  const { service, panels } = fakeService();
  attachNative(service, host);

  const outcome = await panels.get("compact-panel").actions.model({ sessionId: "unknown" }).result(new AbortController().signal);
  assert.equal(calls.length, 0, "nothing runs without an agent");
  assert.equal(outcome.toast, "There is no context to compact yet.");
});

test("the language picker saves a preference and redraws in either language", async () => {
  const { host, calls, localeWrites } = fakeHost();
  const { service, panels, refreshes } = fakeService();
  attachNative(service, host);
  const panel = panels.get("compact-panel");
  const scope = { sessionId: "s1" };

  function assertLanguage({ title, row, selected, autoLabel, modelLabel }) {
    const view = panel.view(scope);
    assert.equal(view.title, title);
    assert.ok(view.children.some((child) => child.type === "keyValue" &&
      child.items.some(([key, value]) => key === row[0] && value === row[1])));
    const actions = view.children.filter((child) => child.type === "actions").flatMap((child) => child.items);
    assert.equal(actions.find(({ action }) => action === "model")?.label, modelLabel);
    assert.deepEqual(actions.filter(({ action }) => action.startsWith("locale-")), [
      { action: "locale-auto", label: autoLabel, style: selected === "auto" ? "primary" : "plain" },
      { action: "locale-en", label: "English", style: selected === "en" ? "primary" : "plain" },
      { action: "locale-zh", label: "简体中文", style: selected === "zh" ? "primary" : "plain" }
    ]);
  }

  const autoView = {
    title: "Compact context", row: ["Plugin language", "Follow Harness"], selected: "auto",
    autoLabel: "Follow Harness", modelLabel: "Default engine"
  };
  assertLanguage(autoView);
  assert.deepEqual(await panel.actions["locale-zh"](scope), { toast: "语言已保存", refresh: true });
  assertLanguage({
    title: "压缩上下文", row: ["插件语言", "简体中文"], selected: "zh",
    autoLabel: "跟随 Harness", modelLabel: "默认引擎压缩"
  });
  assert.equal(panel.actions.model(scope).pending.label, "正在压缩…");

  assert.deepEqual(await panel.actions["locale-en"](scope), { toast: "Language saved", refresh: true });
  assertLanguage({ ...autoView, row: ["Plugin language", "English"], selected: "en" });
  assert.equal(panel.actions.model(scope).pending.label, "Compacting…");

  assert.deepEqual(await panel.actions["locale-auto"](scope), { toast: "Language saved", refresh: true });
  assertLanguage(autoView);
  assert.deepEqual(localeWrites, ["zh", "en", "auto"]);
  assert.deepEqual(refreshes, Array.from({ length: 3 }, () => ({ id: "compact-panel", scope })));
  assert.deepEqual(calls, [], "changing language must not start a compaction");
});

test("the language picker reports a failed save without changing the panel locale", async () => {
  const { host, localeWrites, settings } = fakeHost({
    settings: { locale: "zh" },
    persistLocale: async () => { throw new Error("read-only"); }
  });
  const { service, panels, refreshes } = fakeService();
  attachNative(service, host);
  const panel = panels.get("compact-panel");
  const scope = { sessionId: "s1" };
  const before = panel.view(scope);

  const result = await panel.actions["locale-en"](scope);

  assert.deepEqual(localeWrites, ["en"], "the requested preference went to persistence");
  assert.deepEqual(result, { toast: "未能保存语言：read-only" });
  assert.equal(settings.locale, "zh");
  assert.deepEqual(panel.view(scope), before);
  assert.deepEqual(refreshes, [], "a rejected save does not broadcast a successful change");
});

test("the settings summary follows the live config", () => {
  const { host, settings } = fakeHost({ settings: { locale: "zh" } });
  const { service, panels } = fakeService();
  attachNative(service, host);

  const engineOf = () => {
    const kv = panels.get("compact-panel").view({ sessionId: "s1" }).children.find((c) => c.type === "keyValue");
    return Object.fromEntries(kv.items);
  };

  assert.equal(engineOf()["当前引擎"], "模型");
  assert.equal(engineOf()["网页端折页二次确认"], "开");

  settings.replaceDefault = true;
  settings.confirmFold = false;
  settings.mode = "direct";

  assert.equal(engineOf()["当前引擎"], "机械（本地折页）");
  assert.equal(engineOf()["网页端折页二次确认"], "关");
  assert.equal(engineOf()["压缩方式"], "直接使用备用模型");
});

test("the bridge is registered through ctx.inject, never a hard dependency", () => {
  // A top-level `inject: ["dshGo"]` would keep the whole plugin from starting on
  // the desktop and web profiles, which have no bridge.
  const source = readFileSync(join(root, "lib", "index.js"), "utf8");
  const topLevel = /export const inject = \[([\s\S]*?)\];/.exec(source);
  assert.ok(topLevel, "the plugin still exports its inject list");
  assert.equal(topLevel[1].includes("dshGo"), false, "dshGo must not be a hard dependency");
  assert.ok(source.includes('ctx.inject(["dshGo"], (native) => {') || source.includes("ctx.inject(['dshGo'], (native) => {"));
  assert.ok(source.includes("attachNative(native.dshGo"));
});

test("a finished run shows the same before → after line as the web footer", async () => {
  const { host } = fakeHost({
    settings: { locale: "zh" },
    jobView: { phase: "done", beforeTokens: 48000, afterTokens: 12000 }
  });
  const { service, panels } = fakeService();
  attachNative(service, host);

  // Run once so the panel has an outcome to sit the effect under.
  await actionsOf(panels, "compact-panel").model({ sessionId: "s1" }).result();
  const view = panels.get("compact-panel").view({ sessionId: "s1" });

  const keyValue = view.children.find((c) => c.type === "keyValue" && c.items.some(([k]) => k === "压缩前"));
  assert.ok(keyValue, "the measured before/after is on the panel");
  const shown = Object.fromEntries(keyValue.items);
  assert.equal(shown["压缩前"], "48,000 tokens");
  assert.equal(shown["压缩后"], "12,000 tokens");
  // Same abbreviation the footer uses: whole thousands.
  assert.equal(shown["效果"], "48K → 12K · 省 75%");

  const progress = view.children.find((c) => c.type === "progress");
  assert.ok(progress, "a progress bar shows how much was kept");
  assert.equal(progress.value, 25);
  assert.equal(progress.max, 100);
});

test("no before/after is invented when the controller has not measured one", () => {
  const { host } = fakeHost({ jobView: { phase: "idle", message: "", failures: 0 } });
  const { service, panels } = fakeService();
  attachNative(service, host);

  const view = panels.get("compact-panel").view({ sessionId: "s1" });
  assert.equal(view.children.some((c) => c.type === "progress"), false);
  assert.equal(
    view.children.some((c) => c.type === "keyValue" && c.items.some(([k]) => k === "Before compaction")),
    false
  );
});

test("a half-measured run shows no before/after yet", async () => {
  // The controller publishes beforeTokens while running and afterTokens only when
  // the run lands. Showing a ratio from half the pair would be a made-up number,
  // so the panel waits for both.
  const { host } = fakeHost({ jobView: { phase: "running", beforeTokens: 48000 } });
  const { service, panels } = fakeService();
  attachNative(service, host);

  await panels.get("compact-panel").actions.model({ sessionId: "s1" }).result(new AbortController().signal);

  const view = panels.get("compact-panel").view({ sessionId: "s1" });
  assert.equal(view.children.some((c) => c.type === "progress"), false, "no ratio without both numbers");
  assert.equal(
    view.children.some((c) => c.type === "keyValue" && c.items.some(([k]) => k === "Before compaction")),
    false
  );
  // The run itself still reported its outcome.
  assert.ok(view.children.some((c) => c.type === "callout"));
});

test("engines.dsh admits the prerelease builds it claims to support", async () => {
  // node-semver only lets a prerelease satisfy a range when some comparator in
  // that range sits on the same major.minor.patch tuple and carries a prerelease
  // tag. `>=0.2.1-rc.1 <0.3.0-0` therefore excludes every 0.2.2-rc.x and
  // 0.2.3-alpha.x build — which is what users run. The market reads this exact
  // field to decide which builds a package claims, so a range that silently drops
  // them is worse than no range at all. Each minor needs its own comparator.
  const { satisfies } = await import("semver");
  const range = manifest.engines.dsh;
  for (const version of [
    "0.2.1-rc.1", "0.2.1", "0.2.1-rc.5",
    "0.2.2-rc.1", "0.2.2",
    "0.2.3-alpha.4", "0.2.3-rc.1",
    // 0.3.0-rc.1 is the build this release exists to support.
    "0.3.0-rc.1", "0.3.0", "0.3.1"
  ]) {
    assert.ok(satisfies(version, range), `${version} must satisfy engines.dsh (${range})`);
  }
  for (const version of ["0.1.0-rc.6", "0.2.0-rc.1", "0.3.0-0", "0.4.0-0"]) {
    assert.ok(!satisfies(version, range), `${version} must fall outside engines.dsh`);
  }
  // The same builds the peer ranges claim, so npm and the app agree.
  assert.equal(range, manifest.peerDependencies["@deepseek-ai/dsh-agent"]);
});
