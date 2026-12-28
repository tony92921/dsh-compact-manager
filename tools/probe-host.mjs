#!/usr/bin/env node
/**
 * Load the Host half the way Cordis does and assert what it provides.
 *
 * The Host entry is imported by the Loader and its `apply(ctx, config)` runs with
 * a resolved Config instance. A throw there fails the plugin's fiber, which the
 * desktop shows as a plugin that will not start. This harness stands in the small
 * part of `ctx` this plugin touches and proves:
 *
 *   - the module loads and exports the expected shape
 *   - `apply` registers the command, the HTTP route and the remote service
 *   - the settings facade round-trips a full object into the Config schema
 */

import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

// `apply()` attaches the stats sink, which persists counters under `DSH_HOME`.
// Running this probe must never write into the user's real home, so point the
// variable at a scratch directory *before* anything resolves the path.
process.env.DSH_HOME = join(
  (await import("node:os")).tmpdir(),
  `dsh-compact-manager-probe-${process.pid}`
);

const here = dirname(fileURLToPath(import.meta.url));
const lib = pathToFileURL(join(here, "..", "lib", "index.js")).href;

const module = await import(lib);

assert.equal(module.name, "dsh-compact-manager");
assert.equal(typeof module.apply, "function");
assert.equal(typeof module.Config, "function");
assert.ok(Array.isArray(module.inject), "inject must be a service list");

const { Config } = module;
const config = Config({});

// --- stub context ----------------------------------------------------------
const listeners = [];
const effects = [];
const provided = new Map();
const commands = [];
const routes = [];
const typert = [];
/**
 * `ctx.inject(names, cb)` is how an optional dependency is composed: Cordis runs
 * `cb` with the same ctx once every named service exists, and never otherwise.
 *
 * The stub records the request and does not call back. This probe asserts what the
 * plugin registers unconditionally; the dsh-go half is exercised by
 * test/native.test.js, which drives the bridge directly against a fake service.
 */
const injected = [];
let settingsWrites = [];
let configured;

const ctx = {
  logger: { info() {}, warn() {}, error() {} },
  effect(fn, label) {
    effects.push(label ?? "unnamed");
    const dispose = fn();
    assert.equal(typeof dispose, "function", `effect ${label} must return a disposer`);
    return dispose;
  },
  on(event, handler, options) {
    listeners.push({ event, options });
    return () => {};
  },
  get(name) {
    return undefined;
  },
  inject(names, callback) {
    injected.push({ names, callback });
    return () => {};
  },
  provide(name, value) {
    provided.set(name, value);
    return () => {};
  },
  commands: {
    register(definition) {
      commands.push(definition);
      return () => {};
    }
  },
  typert: {
    register(descriptor) {
      typert.push(descriptor);
      return () => {};
    }
  },
  webServer: {
    register(route) {
      routes.push(route);
      return () => {};
    }
  },
  settings: {
    update(ns, patch) {
      settingsWrites.push({ ns, patch });
      // The real Loader reconciles the profile patch and then writes each volatile
      // field in place, which is what makes the live Config instance the plugin
      // reads from reflect a save. Mirror that so the probe checks the real path.
      for (const [key, value] of Object.entries(patch)) {
        const field = config[key];
        const write = field && Object.getOwnPropertySymbols(field).find((symbol) => String(symbol).includes("volatile.write"));
        if (write) field[write](value);
      }
      return Promise.resolve();
    },
    configure(policy) {
      configured = policy;
      return () => {};
    }
  },
  connection: {
    // `admit` must never be called by the route: DSH admits a request *before*
    // dispatch and hands the handler the admitted Peer as its third argument, so
    // calling `admit` again would be a second gate — and on a real IncomingMessage
    // it throws (`ConnectionTrustRequest` wants `headers: Headers`, which an
    // IncomingMessage does not have). The throw escaped the handler, the framework
    // answered a bodyless 400, and the pane showed "HTTP 400".
    //
    // There is deliberately no `requestRejection` here: that is the 0.3.0 shape,
    // where the method was removed. The probe passes a Peer to the handler, as
    // 0.3.0's web server does, and separately exercises the 0.2.x fallback below.
    admit() {
      throw new TypeError("ctx.connection.admit must not be called by the route: the web server admits it first");
    }
  },
  llm: {
    listProviders: () => [],
    listModels: () => Promise.resolve([]),
    resolveModelInfo: () => Promise.resolve({ context: { contextWindow: 128000 } })
  },
  tokenMeter: { measure: () => ({ totalTokens: 0, surfaceTokens: 0, nodes: [] }), estimateMessage: () => 0 },
  sessionProjections: { stateOf: () => undefined },
  agents: { get: () => undefined },
  registry: { values: () => [] },
  waterfall: (_name, payload, fallback) => fallback()
};

module.apply(ctx, config);

// --- what apply must have registered ---------------------------------------
assert.deepEqual(commands.map((row) => row.name), ["compact-manager"],
  "exactly one command: the fold inspector was removed as redundant with the card");
assert.equal(typeof commands[0].handler, "function");
assert.match(commands[0].description, /compact-manager/);

const http = routes.find((row) => row.path === "/api/dsh-compact-manager/v1");
assert.ok(http, "the browser half's HTTP route must be registered");
assert.equal(http.kind, "exact");
assert.equal(typeof http.handler, "function");

// Drive the handler once. Registration alone proved nothing: the route answered
// 400 on DSH 0.3.0 because it called `connection.requestRejection`, a method that
// release removed, and the throw was swallowed by the handler's own catch. The
// browser then showed "Bad Request" and the footer rendered nothing at all.
{
  const seen = [];
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(body) { seen.push({ status: this.statusCode, body }); },
    writeHead(status) { this.statusCode = status; },
    write(body) { seen.push({ status: this.statusCode, body }); }
  };
  const req = {
    method: "GET",
    url: "/api/dsh-compact-manager/v1?health=1",
    headers: { host: "127.0.0.1:1234" }
  };
  // 0.3.0's web server admits before dispatch and hands the handler its Peer.
  await http.handler(req, res, {});
  assert.ok(seen.length, "the health route must answer, not throw");
  const status = seen[0].status;
  assert.equal(status, 200, `the health route must answer 200, got ${status}: ${String(seen[0].body).slice(0, 120)}`);
  const parsed = JSON.parse(String(seen[0].body));
  assert.equal(typeof parsed, "object", "the health route must answer JSON");
}

// --- admission on both DSH generations -------------------------------------
// 0.2.x does not admit before dispatch; its web server calls the handler with
// `(req, res)` only, so the route must ask `connection.requestRejection` itself.
{
  const answer = async (peer, rejection) => {
    const seen = [];
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      end(body) { seen.push({ status: this.statusCode, body }); },
      writeHead(status) { this.statusCode = status; },
      write(body) { seen.push({ status: this.statusCode, body }); }
    };
    ctx.connection.requestRejection = rejection;
    try {
      await http.handler(reqFor(), res, peer);
    } finally {
      delete ctx.connection.requestRejection;
    }
    return seen[0];
  };
  const reqFor = () => ({
    method: "GET",
    url: "/api/dsh-compact-manager/v1?health=1",
    headers: { host: "127.0.0.1:1234" }
  });

  // With no Peer and no legacy check (a composition that admits nothing) the
  // route must refuse rather than run unauthenticated.
  const bare = await answer(undefined, undefined);
  assert.equal(bare.status, 401, "a route with no admitted Peer and no legacy check must refuse");

  // 0.2.x: a rejection is passed straight through.
  const denied = await answer(undefined, () => 401);
  assert.equal(denied.status, 401, "a legacy requestRejection answer must reach the client");

  // 0.2.x: no rejection means the request proceeds.
  const allowed = await answer(undefined, () => undefined);
  assert.equal(allowed.status, 200, "a server-approved legacy request must reach the handler");

  // A trust check that throws must not crash the route into a bodyless 400, and
  // must not silently allow the request either.
  const thrown = await answer(undefined, () => { throw new Error("boom"); });
  assert.equal(thrown.status, 403, "a throwing trust check must deny, not 400 or 200");
}

assert.ok(provided.has("compactManager"), "remote service must be provided");
assert.ok(provided.has("compactionRoutes"), "route registry must be provided");

const service = provided.get("compactManager");
assert.equal(typeof service.getState, "function");
assert.equal(typeof service.saveConfig, "function");
assert.equal(typeof service.getHealth, "function");
assert.equal(typeof service.getPressure, "function");
assert.ok(service.typertRemote, "service needs its remote descriptor bundle");

assert.equal(typert.length, 1);
// The registry rejects a descriptor without an explicit face before it looks at
// anything else, so this is the first thing the probe must pin down.
assert.equal(typert[0].face, "host", "typert requires face=host");
assert.ok(typert[0].model?.services?.length, "typert needs a service model");
assert.equal(typert[0].model.services[0].key, "compactManager");
const descriptorNames = typert[0].invocations.map((row) => row.method).sort();
assert.deepEqual(descriptorNames, ["getHealth", "getPressure", "getState", "getStatus", "saveConfig"]);
for (const row of typert[0].invocations) {
  for (const parameter of row.parameters) {
    // api-gateway rejects a non-strict parameter codec; typert rejects a strict
    // codec without create(). Both failures abort client activation.
    assert.equal(parameter.codec.mode, "strict", `${row.method}.${parameter.name} must be a strict codec`);
    assert.equal(typeof parameter.codec.create, "function", `${row.method}.${parameter.name} needs create()`);
  }
  assert.equal(row.result.mode, "src-json");
}

// --- ingress hook -----------------------------------------------------------
const preStep = listeners.find((row) => row.event === "agent/pre-step");
assert.ok(preStep, "ingress shaping must hook agent/pre-step");
assert.equal(preStep.options?.prepend, true, "ingress must run before the request is assembled");

// --- settings policy --------------------------------------------------------
assert.deepEqual(configured, { auto: false }, "the plugin page replaces the auto-generated form");

// --- health shape -----------------------------------------------------------
const health = service.getHealth();
for (const key of ["version", "sessionApi", "config", "ingress", "shaping", "compaction", "hook"]) {
  assert.ok(key in health, `health.${key} must be present`);
}
for (const key of ["ok", "shaped", "snapped", "savedTokens", "failures", "lastError"]) {
  assert.ok(key in health.ingress, `health.ingress.${key} must be present`);
}
// The pane reports both strategies, split the way the plugin works. Counting only
// folds once made the model path look like it never ran; a missing field must fail
// here rather than be defaulted at render time, because the split shape is the
// contract the pane reads.
for (const key of ["compactions", "manualRuns", "autoRuns", "failures", "savedTokens", "lastBefore", "lastAfter"]) {
  assert.ok(key in health.compaction.model, `health.compaction.model.${key} must be present`);
  assert.equal(typeof health.compaction.model[key], "number", `health.compaction.model.${key} must be a number`);
}
for (const key of ["manual", "replaced", "live", "lastBefore", "lastAfter", "lastAt"]) {
  assert.ok(key in health.compaction.mechanical, `health.compaction.mechanical.${key} must be present`);
  assert.equal(typeof health.compaction.mechanical[key], "number", `health.compaction.mechanical.${key} must be a number`);
}
// The two groups are disjoint strategies; a shared counter would be double-counted.
// The model group's trigger split is deliberately `manualRuns`/`autoRuns` rather
// than `manual`/`auto`: `manual` already means "manual fold" in the mechanical
// group, and one key meaning two things across groups is how a wrong number gets
// shipped.
assert.equal("manual" in health.compaction.model, false, "the model group must not carry fold counters");
assert.equal("auto" in health.compaction.model, false, "nor a bare 'auto' that could be read as the engine setting");
for (const key of ["live", "wrapped", "mechanicalFolds", "replacedFolds", "unsupported", "unsupportedEngines"]) {
  assert.ok(key in health.hook, `health.hook.${key} must be present`);
}

// --- settings save round-trip ----------------------------------------------
const saved = await service.saveConfig({ provider: "p", model: "m", engine: "ledger", ingress: false });
assert.equal(settingsWrites.length, 1, "save must go through one update");
assert.equal(settingsWrites[0].ns, "dsh-compact-manager");
// Every compaction field is written; language has its own independent operation.
for (const key of Object.keys(config).filter((key) => key !== "locale")) {
  assert.ok(key in settingsWrites[0].patch, `patch must carry ${key}`);
}
assert.equal("locale" in settingsWrites[0].patch, false);
assert.equal(saved.engine, "ledger");
assert.equal(saved.ingress, false);
assert.equal(saved.provider, "p");

// --- stats persistence is actually attached --------------------------------
// `ctx.effect(() => () => { attach(); ... })` registers an effect whose *body*
// only returns a disposer: the attachment never runs, the sink stays null, and
// every counter silently stays in memory. That bug shipped once and looked
// identical to "the file just isn't there yet", so assert the observable effect
// instead of trusting the registration shape.
//
// `hookStats()` reads the same module-level counters the sink fires from, so a
// fold recorded here must leave a file behind at the resolved path.
{
  const { hookStats, noteFold } = await import(
    pathToFileURL(join(here, "..", "lib", "ledger", "hook.js")).href
  );
  const { readStats, statsPath, removeStats } = await import(
    pathToFileURL(join(here, "..", "lib", "ledger", "stats-file.js")).href
  );
  const statsFile = health.statsFile;
  assert.equal(statsFile, statsPath(), "the payload must name the file it persists to");
  const before = hookStats().mechanicalFolds;
  noteFold("manual", { beforeTokens: 1000, afterTokens: 100 });
  assert.equal(hookStats().mechanicalFolds, before + 1, "the counter itself must move");
  // The writer debounces, so give the 800ms window room rather than racing it.
  await new Promise((resolve) => setTimeout(resolve, 1400));
  const stored = await readStats({ path: statsFile });
  assert.ok(stored, `a recorded fold must reach ${statsFile}`);
  assert.equal(stored.mechanicalFolds, before + 1, "the value on disk must match the counter");
  await removeStats({ path: statsFile });
  // Leave no scratch directory behind: this probe runs on every `npm run probe`.
  await (await import("node:fs/promises")).rm(process.env.DSH_HOME, { recursive: true, force: true });
}

console.log(`OK: ${effects.length} effects, ${listeners.length} event hooks, ${commands.length} command, ${routes.length} route`);
console.log(`    service methods: ${descriptorNames.join(", ")}`);
