import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { apply } from "../lib/index.js";
import { DEFAULTS, NS, SERVICE } from "../lib/config.js";

function makeHost(t, { initial, preferred, agent, engineContext, llmOverrides } = {}) {
  const values = { ...DEFAULTS, ...initial };
  const patches = [];
  const disposers = [];
  let route, command, service;
  const engine = { compactRegion() {}, compactIfNeeded() {}, compactNow() {} };
  const fiber = { uid: 1, entry: { options: { name: "@deepseek-ai/dsh-compaction-basic" } }, ctx: { ...engineContext, get: () => engine } };
  const ctx = {
    registry: new Map([["engine", { fibers: [fiber] }]]),
    effect(fn, label) {
      if (label === "dsh-compact-manager: stats persistence") return;
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
    },
    on() {},
    provide(key, value) { if (key === SERVICE) service = value; },
    inject() {},
    settings: {
      describe: () => [{ ns: "locale", value: { preference: preferred } }],
      update: async (ns, patch) => {
        assert.equal(ns, NS);
        patches.push(patch);
        Object.assign(values, patch);
      }
    },
    webServer: { register: (record) => { route = record.handler; } },
    commands: { register: (record) => { command = record; } },
    typert: { register() {} },
    agents: { get: (id) => id === agent?.session.id ? agent : undefined, list: () => [] },
    sessionProjections: { stateOf: () => undefined },
    tokenMeter: engineContext?.tokenMeter ?? { measure: () => ({}) },
    llm: { listProviders: () => [], ...llmOverrides }
  };
  apply(ctx, Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, { get: () => values[key] }])));
  t.after(async () => { for (const dispose of disposers.reverse()) await dispose(); });

  return {
    command, service, patches,
    async http(query = "", { method = "GET", headers, body } = {}) {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
      req.method = method;
      req.url = `/api/dsh-compact-manager/v1${query}`;
      req.headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers };
      let status, json;
      const response = { writeHead: (code) => { status = code; }, end: (text) => { json = JSON.parse(text); } };
      await route(req, response);
      return { status, json };
    }
  };
}

const previousHome = process.env.DSH_HOME;
const home = await mkdtemp(join(tmpdir(), "compact-host-locale-"));
process.env.DSH_HOME = home;
test.after(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const HAN = /\p{Script=Han}/u;

test("locale actions update only language, even with a stale provider; GET observes the change", async (t) => {
  let lookups = 0;
  const host = makeHost(t, {
    initial: { provider: "removed-provider", model: "removed-model" },
    llmOverrides: { resolveModelInfo() { lookups++; throw new Error("provider no longer exists"); } }
  });
  const setLocale = (locale, hint) => host.http(`?locale=${hint}`, { method: "POST", body: { action: "locale", locale } });
  assert.deepEqual(await host.http("?preferences=1"), { status: 200, json: { locale: "auto" } });
  const invalid = await setLocale("zh-CN", "zh");
  assert.equal(invalid.status, 400);
  assert.match(invalid.json.error, HAN);
  assert.deepEqual(host.patches, []);

  const updated = await setLocale("zh", "en");
  assert.equal(updated.status, 200);
  assert.equal(updated.json.config.locale, "zh");
  assert.equal(updated.json.config.provider, "removed-provider");
  assert.equal(updated.json.config.model, "removed-model");
  assert.equal(lookups, 0);
  assert.deepEqual(host.patches, [{ locale: "zh" }]);
  assert.deepEqual(await host.http("?preferences=1"), { status: 200, json: { locale: "zh" } });
  assert.equal((await setLocale("en-GB", "en")).status, 400);
  assert.match((await host.http("?threshold=1&locale=en")).json.text, HAN, "stored override wins over a request hint");
  const legacy = await host.http("", { method: "POST", body: { action: "settings", config: { locale: "en" } } });
  assert.equal(legacy.json.config.locale, "zh", "a stale whole-form payload cannot undo the language picker");
  assert.equal(Object.hasOwn(host.patches[1], "locale"), false);
  assert.equal((await setLocale("auto", "en")).json.config.locale, "auto");
  assert.doesNotMatch((await host.http("?threshold=1&locale=en")).json.text, HAN);
});

test("Auto uses query or Accept-Language for HTTP, and optional Host preference for slash and remote calls", async (t) => {
  const host = makeHost(t, { preferred: "zh-Hans" });
  const headers = { "accept-language": "fr-CA, zh-CN;q=0.8, en;q=0.4" };
  const zh = await host.http("?threshold=1", { headers });
  const en = await host.http("?threshold=1&locale=en-GB", { headers });
  assert.equal(zh.status, 200);
  assert.equal(en.status, 200);
  assert.deepEqual(zh.json.spec, en.json.spec);
  assert.match(zh.json.text, /无法计算/);
  assert.match(en.json.text, /unavailable/);
  assert.doesNotMatch((await host.http("?threshold=1")).json.text, HAN, "HTTP without a hint falls back to English");

  const result = await host.http("?models=1", { headers });
  const tiny = result.json.sizes.find(({ id }) => id === "tiny");
  assert.equal(tiny.label, tiny.labels.zh);
  assert.match(tiny.labels.zh, HAN);
  assert.doesNotMatch(tiny.labels.en, HAN);
  assert.equal((await host.http("?models=1&locale=en", { headers })).json.sizes[0].label, tiny.labels.en);

  assert.match(host.command.description, HAN);
  assert.match((await host.command.handler({ rawInput: "unsupported" })).text, /用法/);
  assert.match(host.service.getStatus().text, /触发线/);
  const crossSite = await host.http("?locale=zh", { headers: { "sec-fetch-site": "cross-site" } });
  assert.deepEqual(crossSite, { status: 403, json: { error: "禁止访问" } });
  const wrongOrigin = await host.http("?locale=en", { headers: { origin: "https://other.example", host: "localhost" } });
  assert.deepEqual(wrongOrigin, { status: 403, json: { error: "Forbidden" } });
});

test("HTTP probe errors keep provider text verbatim while plugin messages switch language", async (t) => {
  const providerError = "Quota exceeded: consultez l’administrateur";
  const host = makeHost(t, {
    initial: { provider: "p", model: "m" },
    llmOverrides: {
      stream() { throw new Error("should never spend a provider request"); },
      resolveModelInfo() { throw new Error(providerError); }
    }
  });
  for (const locale of ["en", "zh"]) {
    const { json } = await host.http(`?probe=1&model=1&locale=${locale}`);
    assert.equal(json.phase, "resolve");
    assert.equal(json.error, providerError);
  }
  assert.match((await host.http("?probe=1&model=2&locale=zh")).json.error, /没有配置/);
  assert.match((await host.http("?probe=1&model=2&locale=en")).json.error, /not configured/);
});

function makeAgent() {
  const surface = { nodes: [], replaceGeneration: 0 };
  const events = [];
  const session = {
    id: "s1", surface,
    get seq() { return events.length; },
    eventAt: (seq) => events[seq],
    requestHeader: () => ({ config: { provider: "p", model: "context" } }),
    deriveEventMessage: ({ data }) => data.message,
    append(type, data, { surfaceOp } = {}) {
      const event = { seq: events.length, type, data };
      events.push(event);
      if (surfaceOp) {
        const first = surface.nodes.indexOf(surfaceOp.startSeq);
        const last = surface.nodes.indexOf(surfaceOp.endSeq);
        surface.nodes.splice(first, last - first + 1, event.seq);
        surface.replaceGeneration++;
      }
      return event;
    }
  };
  for (let i = 0; i < 4; i++) {
    const message = { role: "user", content: [{ type: "text", text: `Goal ${i}\n${"historic detail ".repeat(720)}` }], source: { kind: "user" } };
    surface.nodes.push(session.append("user/message", { message }).seq);
  }
  const agent = {
    session,
    status: "idle",
    runMaintenance(run) { return this.pending = run(new AbortController().signal); }
  };
  const tokenMeter = {
    measure() {
      const nodes = surface.nodes.map((seq) => {
        const tokens = Math.ceil(JSON.stringify(events[seq].data).length / 4);
        return { seq, tokens, heuristicTokens: tokens };
      });
      const totalTokens = nodes.reduce((sum, node) => sum + node.tokens, 0);
      return { nodes, totalTokens, surfaceTokens: totalTokens, baseline: { kind: "estimated", tokens: totalTokens } };
    },
    estimateMessage: (message) => JSON.stringify(message).length / 4
  };
  return { agent, tokenMeter };
}

for (const action of ["mechanical", "configured"]) {
  test(`HTTP exposes stable ${action === "mechanical" ? "mechanical kind" : "merge stage"} with per-request progress text`, { timeout: 2000 }, async (t) => {
    const { agent, tokenMeter } = makeAgent();
    const started = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const pause = async () => { started.resolve(); await finish.promise; };
    const resolveModelInfo = async (provider, id) => ({ provider, id, context: { contextWindow: id === "context" ? 100_000 : 8192 } });
    const llm = {
      resolveModelInfo,
      async *stream({ messages }) {
        const prompt = messages[0].content[0].text;
        const isMerge = prompt.startsWith("Merge chronological checkpoints");
        if (isMerge) await pause();
        yield { type: "text-delta", index: 0, text: isMerge ? "Condensed checkpoint." : "An intermediate checkpoint with several details to merge." };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    };
    const host = makeHost(t, {
      initial: { mode: "direct", provider: "p", model: "helper" },
      agent,
      engineContext: { tokenMeter, llm, sessions: { flush: action === "mechanical" ? pause : async () => {} } },
      llmOverrides: llm
    });
    const query = (locale) => host.http(`?sessionId=s1&locale=${locale}`);
    try {
      const accepted = await host.http("?locale=zh", { method: "POST", body: { action, sessionId: "s1" } });
      assert.equal(accepted.status, 200, accepted.json.error);
      assert.ok(agent.pending, "job entered maintenance");
      await Promise.race([started.promise, agent.pending.then(async () => {
        assert.fail(`job ended before reaching progress gate: ${(await query("en")).json.job.message}`);
      })]);
      const [en, zh] = await Promise.all([query("en"), query("zh")]);
      assert.equal(en.json.job.phase, "running");
      assert.equal(zh.json.job.phase, "running");
      assert.doesNotMatch(en.json.job.message, HAN);
      assert.match(zh.json.job.message, HAN);
      if (action === "mechanical") {
        assert.equal(en.json.job.kind, "mechanical");
        assert.equal(zh.json.job.kind, "mechanical");
      } else {
        assert.equal(en.json.job.stage, "merge");
        assert.equal(zh.json.job.stage, "merge");
      }
    } finally {
      finish.resolve();
      await agent.pending;
    }
    const done = await query("en");
    assert.equal(done.json.job.phase, "done", done.json.job.message);
    assert.equal(done.json.job.kind, undefined);
    assert.equal(done.json.job.stage, undefined);
    if (action === "mechanical") assert.match(done.json.job.message, /Folded/);
  });
}
