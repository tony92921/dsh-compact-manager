/**
 * Tests for the automatic-compaction trigger resolver.
 *
 * Since DSH 0.4.0-rc.1 compaction-basic computes
 * `floor(min(window × ratio, window − headroom))`; the output reservation no
 * longer lowers the trigger. The rest pins which limit won, impossible
 * configurations, and the plugin's separate raw-tail retention budget.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { LIMITS, describeThreshold, resolveThreshold } from "../lib/threshold.js";

const DEFAULTS = { thresholdRatio: 0.9, headroomTokens: 32768, retainRatio: 0.16 };

test("a large window is governed by the ratio, not by headroom", () => {
  // 1M window: 900,000 by ratio vs 967,232 by headroom — the ratio is tighter.
  const spec = resolveThreshold(1_000_000, 32768, DEFAULTS);
  assert.equal(spec.known, true);
  assert.equal(spec.byRatio, 900_000);
  assert.equal(spec.byHeadroom, 967_232);
  assert.equal(spec.thresholdTokens, 900_000);
  assert.equal(spec.cappedBy, "ratio");
  assert.equal(spec.thresholdPercent, 90);
});

test("a small window is governed by the fixed headroom", () => {
  // 131,072 window: 98,304 by headroom (75%) beats 117,964 by ratio.
  const spec = resolveThreshold(131_072, 32768, DEFAULTS);
  assert.equal(spec.known, true);
  assert.equal(spec.byRatio, 117_964);
  assert.equal(spec.byHeadroom, 98_304);
  assert.equal(spec.thresholdTokens, 98_304);
  assert.equal(spec.cappedBy, "headroom");
  assert.equal(spec.thresholdPercent, 75);
});

test("the trigger no longer deducts the output reservation", () => {
  // 0.4.0-rc.1 removed the output cap from the pressure trigger: on the default
  // 1,048,576-token window the trigger is 943,718, not 727,040.
  const withReservation = resolveThreshold(1_048_576, 256_000, DEFAULTS);
  const withoutReservation = resolveThreshold(1_048_576, 0, DEFAULTS);
  assert.equal(withReservation.thresholdTokens, 943_718);
  assert.equal(withoutReservation.thresholdTokens, 943_718);
  assert.equal(withReservation.byHeadroom, 1_015_808);
  assert.equal(withoutReservation.byHeadroom, 1_015_808);
  // The reservation still prices the retained-tail budget.
  assert.equal(withoutReservation.retainTokens, Math.floor(1_048_576 * 0.16));
  assert.equal(withReservation.retainTokens, Math.floor((1_048_576 - 256_000) * 0.16));
});

test("the crossover window is where the two limits meet", () => {
  // Solving 0.9W = W - 32768 gives W = 327,680. Just under it headroom wins;
  // just over it the ratio does.
  const below = resolveThreshold(327_000, 32768, DEFAULTS);
  const above = resolveThreshold(328_000, 32768, DEFAULTS);
  assert.equal(below.cappedBy, "headroom");
  assert.equal(above.cappedBy, "ratio");
});

test("a 200K window lands between the two regimes", () => {
  const spec = resolveThreshold(200_000, 32768, DEFAULTS);
  assert.equal(spec.thresholdTokens, 167_232, "window 200,000 minus headroom 32,768");
  assert.equal(spec.cappedBy, "headroom");
  assert.ok(Math.abs(spec.thresholdPercent - 83.616) < 0.001);
});

test("retain is a fraction of the message budget, not of the window", () => {
  const spec = resolveThreshold(1_000_000, 32768, DEFAULTS);
  // (1,000,000 - 32,768) × 0.16 = 154,757, not 1,000,000 × 0.16.
  assert.equal(spec.retainTokens, Math.floor((1_000_000 - 32768) * 0.16));
  assert.equal(spec.retainClamped, false);
});

test("an unknown window reports why instead of inventing a number", () => {
  for (const value of [0, -1, NaN, undefined]) {
    const spec = resolveThreshold(value, 32768, DEFAULTS);
    assert.equal(spec.known, false, `window ${value} must not produce a trigger`);
    assert.equal(spec.reason, "no-window");
  }
});

test("a headroom that eats the whole window is reported, not hidden", () => {
  // This configuration never compacts: pressureBudget <= 0 makes the official
  // engine throw, so the page must say so rather than show "0 tok".
  const spec = resolveThreshold(100_000, 32768, { ...DEFAULTS, headroomTokens: 120_000 });
  assert.equal(spec.known, false);
  assert.equal(spec.reason, "headroom-over-budget");
  assert.equal(spec.messageBudget, 67_232);
  assert.equal(spec.contextWindow, 100_000);
});

test("an output reservation larger than the window is reported", () => {
  const spec = resolveThreshold(10_000, 20_000, DEFAULTS);
  assert.equal(spec.known, false);
  assert.equal(spec.reason, "reserved-over-window");
});

test("a retain ratio that would swallow the compactable region is clamped", () => {
  // 50% retain on a 1M window gives 483,616 tokens, well above a 150,000 threshold.
  // Left alone, selectCompactableRange would refuse every single time.
  const spec = resolveThreshold(1_000_000, 32768, { thresholdRatio: 0.15, headroomTokens: 65536, retainRatio: 0.5 });
  assert.equal(spec.known, true);
  assert.equal(spec.thresholdTokens, 150_000);
  assert.equal(spec.retainClamped, true);
  assert.equal(spec.retainTokens, 75_000, "clamped to half the threshold");
  assert.ok(spec.retainTokens < spec.thresholdTokens);
});

test("inputs are clamped into the supported range instead of rejected", () => {
  const spec = resolveThreshold(1_000_000, 0, { thresholdRatio: 5, headroomTokens: -100, retainRatio: 9 });
  assert.equal(spec.known, true);
  assert.equal(spec.thresholdRatio, LIMITS.ratio.max);
  assert.equal(spec.headroomTokens, LIMITS.headroom.min);
  assert.equal(spec.retainRatio, LIMITS.retain.max);
});

test("description names the limit that won, so the number is readable", () => {
  const large = resolveThreshold(1_000_000, 32768, DEFAULTS);
  const small = resolveThreshold(131_072, 32768, DEFAULTS);
  assert.match(describeThreshold(large), /set by trigger ratio/);
  assert.match(describeThreshold(small), /set by headroom/);
  assert.match(describeThreshold(large, "zh"), /由触发线比例决定/);
  assert.match(describeThreshold(small, "zh"), /由预留空间决定/);
});

test("description explains an unresolvable configuration in words", () => {
  const missing = resolveThreshold(0, 0, DEFAULTS);
  assert.match(describeThreshold(missing), /unavailable.*no known context window/);
  assert.match(describeThreshold(missing, "zh"), /无法计算.*没有可确认的上下文容量/);
  const blocked = resolveThreshold(100_000, 32768, { ...DEFAULTS, headroomTokens: 120_000 });
  assert.match(describeThreshold(blocked), /headroom of 120000 leaves no room in the 100000-token window/);
  assert.match(describeThreshold(blocked, "zh"), /预留空间 120000 已吃满窗口 100000/);
});

test("the trigger never exceeds the window it is measured against", () => {
  for (const window of [8_192, 32_768, 131_072, 200_000, 1_000_000, 2_000_000]) {
    for (const reserved of [0, 4_096, 32_768, 128_000]) {
      const spec = resolveThreshold(window, reserved, DEFAULTS);
      if (!spec.known) continue;
      assert.ok(spec.thresholdTokens > 0, `window ${window}/${reserved} must allow a trigger`);
      assert.ok(spec.thresholdTokens <= window, "a trigger outside the window would never fire");
      assert.ok(spec.retainTokens < spec.thresholdTokens, "the retained tail must leave something foldable");
    }
  }
});
