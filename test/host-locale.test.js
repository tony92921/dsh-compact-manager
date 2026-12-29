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
  const state = { preferred };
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
      describe: () => [{ ns: "locale", value: { preference: state.preferred } }],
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
    setPreferred(value) { state.preferred = value; },
    async http(query = "", { method = "GET", headers, body } = {}) {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
      req.method = method;
      req.url = `/api/dsh-compact-manager/v1${query}`;
      req.headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers };
      let status, json;
      const response = { writeHead: (code) => { status = code; }, end: (text) => { json = JSON.parse(text); } };
      await route(req, response, { uid: 1 });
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

test("Harness global language drives plugin messages without writing a plugin setting", async (t) => {
  const host = makeHost(t, {
    initial: { provider: "removed-provider", model: "removed-model" },
    llmOverrides: { resolveModelInfo() { throw new Error("provider no longer exists"); } }
  });
  assert.equal((await host.http("?threshold=1")).status, 200);
  assert.match((await host.http("?threshold=1")).json.text, /无法计算/, "unknown Harness locale falls back to Chinese");
  assert.deepEqual(host.patches, [], "language is never written to the plugin config");

  host.setPreferred("en");
  const en = await host.http("?threshold=1");
  assert.equal(en.status, 200);
  assert.match(en.json.text, /unavailable/);
  const enModels = await host.http("?models=1");
  assert.equal(enModels.json.sizes[0].label, enModels.json.sizes[0].labels.en);
  assert.doesNotMatch((await host.command.handler({ rawInput: "unsupported" })).text, HAN);
  assert.doesNotMatch((await host.service.getStatus().text), HAN);
  const enHost = makeHost(t, { preferred: "en" });
  assert.doesNotMatch(enHost.command.description, HAN, "command description is localized from the global language at registration");
  assert.deepEqual(await host.http("", { headers: { "sec-fetch-site": "cross-site" } }),
    { status: 403, json: { error: "Forbidden" } });

  host.setPreferred("zh-Hans");
  const zh = await host.http("?threshold=1");
  assert.match(zh.json.text, /无法计算/);
  const zhModels = await host.http("?models=1");
  assert.equal(zhModels.json.sizes[0].label, zhModels.json.sizes[0].labels.zh);
  assert.match(zhModels.json.sizes[0].label, HAN);
  assert.match(host.command.description, HAN);
  assert.match((await host.command.handler({ rawInput: "unsupported" })).text, /用法/);
  assert.match((await host.service.getStatus().text), /触发线/);
  assert.deepEqual(await host.http("", { headers: { "sec-fetch-site": "cross-site" } }),
    { status: 403, json: { error: "禁止访问" } });
  assert.deepEqual(host.patches, []);
});

test("HTTP probe errors keep provider text verbatim while plugin messages follow the global language", async (t) => {
  const providerError = "Quota exceeded: consultez l’administrateur";
  const host = makeHost(t, {
    initial: { provider: "p", model: "m" },
    llmOverrides: {
      stream() { throw new Error("should never spend a provider request"); },
      resolveModelInfo() { throw new Error(providerError); }
    }
  });
  for (const preference of ["en", "zh"]) {
    host.setPreferred(preference);
    const { json } = await host.http("?probe=1&model=1");
    assert.equal(json.phase, "resolve");
    assert.equal(json.error, providerError);
  }
  host.setPreferred("zh");
  assert.match((await host.http("?probe=1&model=2")).json.error, /没有配置/);
  host.setPreferred("en");
  assert.match((await host.http("?probe=1&model=2")).json.error, /not configured/);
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
    try {
      const accepted = await host.http("", { method: "POST", body: { action, sessionId: "s1" } });
      assert.equal(accepted.status, 200, accepted.json.error);
      assert.ok(agent.pending, "job entered maintenance");
      await Promise.race([started.promise, agent.pending.then(async () => {
        assert.fail(`job ended before reaching progress gate: ${(await host.http("?sessionId=s1")).json.job.message}`);
      })]);
      host.setPreferred("en");
      const en = await host.http("?sessionId=s1");
      host.setPreferred("zh");
      const zh = await host.http("?sessionId=s1");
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
    host.setPreferred("en");
    const done = await host.http("?sessionId=s1");
    assert.equal(done.json.job.phase, "done", done.json.job.message);
    assert.equal(done.json.job.kind, undefined);
    assert.equal(done.json.job.stage, undefined);
    if (action === "mechanical") assert.match(done.json.job.message, /Folded/);
  });
}

test("settings save tolerates an unchanged model that no longer resolves", async (t) => {
  const host = makeHost(t, {
    initial: {
      provider: "removed-provider", model: "removed-model",
      fallbackProvider: "gone", fallbackModel: "gone-model"
    },
    llmOverrides: {
      resolveModelInfo() { throw new Error("pi-ai provider has no configured model"); }
    }
  });
  const base = {
    ...DEFAULTS,
    provider: "removed-provider", model: "removed-model",
    fallbackProvider: "gone", fallbackModel: "gone-model",
    officialExtraPrompt: "官方补充", rescueExtraPrompt: "救援补充"
  };
  const saved = await host.http("", { method: "POST", body: { action: "settings", config: base } });
  assert.equal(saved.status, 200, saved.json.error);
  assert.equal(saved.json.config.officialExtraPrompt, "官方补充");
  assert.equal(saved.json.config.rescueExtraPrompt, "救援补充");
  assert.equal(host.patches.length, 1);
  assert.equal(host.patches[0].officialExtraPrompt, "官方补充");

  // A newly chosen model that cannot resolve is still rejected.
  const changed = await host.http("", {
    method: "POST",
    body: { action: "settings", config: { ...base, provider: "other", model: "other-model" } }
  });
  assert.equal(changed.status, 400);
  assert.match(changed.json.error, /no configured model/);
  assert.equal(host.patches.length, 1, "the rejected write must not be stored");
});
