/**
 * Tests for the durable diagnostics counters.
 *
 * Two failure modes matter here, and both are silent:
 *
 * 1. **History lost on restart.** The counters answered "did this strategy run
 *    during this Host?", so after a restart a setting that had worked for days
 *    still read zero. Persisting them is only useful if the restore path cannot
 *    be disabled by a corrupt file, which is what these tests pin.
 * 2. **A bad file breaking compaction.** The counters are written from inside
 *    `noteFold`, on the fold path. If a failed write escaped from there it would
 *    turn a fold that already succeeded into an error the user sees — so the sink
 *    is proven to swallow, not to propagate.
 *
 * The file is written to a temp directory rather than the real `DSH_HOME`: a test
 * that clobbered the user's actual history would be worse than no test.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStatsWriter,
  readStats,
  removeStats,
  statsPath,
  writeStats
} from "../lib/ledger/stats-file.js";
import {
  hookStats,
  hydrateFoldStats,
  noteFold,
  noteModel,
  noteModelTarget,
  resetFoldStats,
  setStatsSink
} from "../lib/ledger/hook.js";

/** One throwaway directory per test, removed afterwards. */
async function withTempDir(run) {
  const dir = await mkdtemp(join(tmpdir(), "dcm-stats-"));
  try {
    return await run(join(dir, "stats.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("counters survive a restart", async () => {
  await withTempDir(async (path) => {
    resetFoldStats();
    noteFold("manual");
    noteModel(1000, 400);
    noteModelTarget({ provider: "qoder", model: "qfmodel", reasoningEffort: "off" });

    await writeStats(hookStats(), { path });

    // Simulate a Host restart: memory is gone, the file is not.
    resetFoldStats();
    assert.equal(hookStats().mechanicalFolds, 0, "reset must actually clear memory");

    const stored = await readStats({ path });
    hydrateFoldStats(stored);

    const stats = hookStats();
    assert.equal(stats.mechanicalFolds, 1);
    assert.equal(stats.modelCompactions, 1);
    assert.equal(stats.modelSavedTokens, 600, "saved tokens must be the difference, not a separate total");
    assert.equal(stats.lastModelProvider, "qoder");
    assert.equal(stats.lastModelId, "qfmodel");
  });
});

test("a corrupt file is ignored instead of stopping the plugin", async () => {
  await withTempDir(async (path) => {
    await writeFile(path, "{ this is not json", "utf8");
    let reported = 0;
    const stored = await readStats({ path, onError: () => { reported += 1; } });
    assert.equal(stored, null, "unparsable JSON must read as 'no history', not throw");
    assert.equal(reported, 1, "the failure must be reportable, or it is invisible");

    // A missing file is the normal first run and must not be reported as an error.
    let missingReported = 0;
    assert.equal(await readStats({ path: join(path, "..", "nope.json"), onError: () => { missingReported += 1; } }), null);
    assert.equal(missingReported, 0, "ENOENT is not an error worth logging");
  });
});

test("a wrong format or wrong shape is discarded", async () => {
  await withTempDir(async (path) => {
    await writeFile(path, JSON.stringify({ format: 999, counters: { mechanicalFolds: 5 } }), "utf8");
    assert.equal(await readStats({ path }), null, "a future format must not be read as if it were this one");

    await writeFile(path, JSON.stringify({ format: 1, counters: [1, 2, 3] }), "utf8");
    assert.equal(await readStats({ path }), null, "an array is not a counter block");
  });
});

test("hydrate coerces field types so the pane cannot render a string as a number", async () => {
  resetFoldStats();
  const applied = hydrateFoldStats({
    mechanicalFolds: "12",     // wrong type: dropped
    modelCompactions: -3,      // wrong sign: clamped
    lastModelProvider: "qoder",
    lastModelFellBack: "yes",  // wrong type: dropped
    unknownField: 7            // not a counter: ignored
  });
  const stats = hookStats();
  assert.equal(stats.mechanicalFolds, 0, "a string where a number belongs must be dropped");
  assert.equal(stats.modelCompactions, 0, "a negative count must be clamped, not accepted");
  assert.equal(stats.lastModelProvider, "qoder");
  assert.equal(stats.lastModelFellBack, false);
  // `modelCompactions` counts as applied: the value was a usable number and got
  // clamped to zero, which is a repair rather than a rejection. The entries that
  // are absent from `applied` are the ones whose type was wrong.
  assert.deepEqual(applied.sort(), ["lastModelProvider", "modelCompactions"]);
});

test("a throwing sink never escapes into the call that recorded the counter", () => {
  resetFoldStats();
  const detach = setStatsSink(() => { throw new Error("disk on fire"); });
  try {
    // A fold that records its counter and then throws would fail after the fold
    // already happened, which the user reads as "the fold failed".
    assert.doesNotThrow(() => noteFold("manual"));
    assert.equal(hookStats().mechanicalFolds, 1, "the counter must still be recorded");
  } finally {
    detach();
  }
});

test("the detach function only removes the sink it installed", () => {
  resetFoldStats();
  let calls = 0;
  const detachFirst = setStatsSink(() => { calls += 1; });
  const detachSecond = setStatsSink(() => { calls += 10; });
  // Disposing the first registration must not tear down the live one: effects can
  // dispose out of order, and the plugin would then stop persisting silently.
  detachFirst();
  noteFold("manual");
  assert.equal(calls, 10, "the second sink must still be installed");
  detachSecond();
  noteFold("manual");
  assert.equal(calls, 10, "after detaching there is no sink left");
});

test("the debounced writer coalesces a burst into one file", async () => {
  await withTempDir(async (path) => {
    resetFoldStats();
    let writes = 0;
    const writer = createStatsWriter(() => hookStats(), {
      path,
      delayMs: 20,
      onError: () => { writes = -1; }
    });
    const detach = setStatsSink(() => writer.save());
    try {
      noteFold("manual");
      noteFold("manual");
      noteFold("replaced");
      await writer.flush();
      const stored = await readStats({ path });
      assert.equal(writes, 0, "the write must not fail");
      assert.equal(stored.mechanicalFolds, 2);
      assert.equal(stored.replacedFolds, 1, "a coalesced write must still carry every counter");
    } finally {
      detach();
      writer.dispose();
    }
  });
});

test("clearing removes the file so the next start takes the first-run path", async () => {
  await withTempDir(async (path) => {
    resetFoldStats();
    noteFold("manual");
    await writeStats(hookStats(), { path });
    assert.ok(await readStats({ path }), "precondition: a file exists");

    await removeStats({ path });
    assert.equal(await readStats({ path }), null);

    // Removing an absent file is not an error: the button is idempotent.
    await removeStats({ path });
  });
});

test("the file is namespaced and lives in the DSH home", () => {
  const saved = process.env.DSH_HOME;
  try {
    process.env.DSH_HOME = join(tmpdir(), "dcm-home");
    assert.equal(statsPath(), join(tmpdir(), "dcm-home", "compact-manager-stats.json"));

    delete process.env.DSH_HOME;
    assert.match(statsPath(), /\.dsh[\\/]compact-manager-stats\.json$/);
  } finally {
    if (saved === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = saved;
  }
});

test("the stored file stays readable JSON with the format stamp", async () => {
  await withTempDir(async (path) => {
    resetFoldStats();
    noteFold("replaced");
    await writeStats(hookStats(), { path });
    const parsed = JSON.parse(await readFile(path, "utf8"));
    assert.equal(parsed.format, 1, "the format stamp is what lets a future version discard it cleanly");
    assert.equal(parsed.counters.replacedFolds, 1);
  });
});
