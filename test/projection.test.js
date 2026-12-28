/**
 * Cross-version projection reads.
 *
 * DSH 0.4 exposes view values through getProjections and deprecates the
 * registry-level stateOf. The plugin keeps a stateOf fallback for older hosts,
 * and callers accept both raw-state and view shapes.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readSessionProjection } from "../lib/ledger/ctx.js";
import { Controller } from "../lib/controller.js";

test("projection reads prefer 0.4 getProjections and fall back to stateOf", () => {
  const session = { id: "s1" };
  const calls = [];
  const modern = {
    sessionProjections: {
      getProjections(subject, keys) {
        calls.push({ subject, keys });
        return { values: { modelSelection: { lastUsed: null, next: { provider: "p", model: "m" } } } };
      }
    }
  };
  assert.deepEqual(readSessionProjection(modern, session, "modelSelection"), {
    lastUsed: null,
    next: { provider: "p", model: "m" }
  });
  assert.deepEqual(calls, [{ subject: session, keys: ["modelSelection"] }]);

  let legacyCalls = 0;
  const legacy = {
    sessionProjections: {
      stateOf(subject, key) {
        legacyCalls += 1;
        assert.equal(subject, session);
        assert.equal(key, "modelSelection");
        return { pending: null, lastUsed: { provider: "old", model: "one" } };
      }
    }
  };
  assert.deepEqual(readSessionProjection(legacy, session, "modelSelection"), {
    pending: null,
    lastUsed: { provider: "old", model: "one" }
  });
  assert.equal(legacyCalls, 1);
});

test("controller current reads the 0.4 modelSelection view's next field", () => {
  const ctx = {
    sessionProjections: {
      getProjections() {
        return {
          values: {
            modelSelection: {
              lastUsed: { provider: "old", model: "used", reasoningEffort: "low" },
              next: { provider: "pending", model: "next", reasoningEffort: "high" }
            }
          }
        };
      }
    }
  };
  const controller = { ctx, routes: undefined };
  const agent = {
    session: { requestHeader: () => undefined },
    options: { provider: "opt", model: "fallback" }
  };
  assert.deepEqual(Controller.prototype.current.call(controller, agent), {
    provider: "pending",
    model: "next",
    reasoningEffort: "high"
  });
});
