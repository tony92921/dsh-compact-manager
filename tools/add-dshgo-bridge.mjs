/**
 * Wire the dsh-go bridge into the host plugin.
 *
 * The bridge body lives in `lib/native.js`; this tool only adds the three things
 * `lib/index.js` needs: the import, the guarded `ctx.inject`, and the call. Keeping
 * the body out of this file avoids nesting a template literal inside a template
 * literal, which is how the first attempt broke.
 *
 * Assertion-based: every anchor must be found exactly once.
 */
import { readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../lib/index.js", import.meta.url);
let source = readFileSync(FILE, "utf8");

const count = (needle) => source.split(needle).length - 1;
function swap(from, to, label) {
  const hits = count(from);
  if (hits !== 1) throw new Error(`${label}: expected 1 hit, found ${hits}`);
  source = source.replace(from, to);
}

// 1. Import. Anchor on the last local import so the list stays grouped.
swap(
  'import { TYPERT } from "./typert.js";',
  'import { TYPERT } from "./typert.js";\nimport { attachNative } from "./native.js";',
  "import"
);

// 2. Registration, immediately after the drain effect that owns the in-flight set.
swap(
  '  ctx.effect(() => () => Promise.allSettled(active), "dsh-compact-manager: drain");\n',
  `  ctx.effect(() => () => Promise.allSettled(active), "dsh-compact-manager: drain");

  // dsh-go (Android native) has no slot inside its own context popup, so the two
  // manual buttons become one composer action that opens this plugin's panel —
  // see lib/native.js. Written as \`ctx.inject(["dshGo"], …)\` and not as a top-level
  // \`inject: ["dshGo"]\`: the latter would keep the whole plugin from starting on
  // any host without the bridge, including the desktop and web profiles.
  //
  // The callback receives a *scoped ctx*, not the service; \`native.dshGo\` is set on
  // it by the bridge, which is why the same name is destructured there.
  ctx.inject(["dshGo"], (native) => {
    attachNative(native.dshGo, { settings, controller, ctx, runCompaction });
  });
`,
  "registration"
);

// 3. Everything the bridge reaches for must exist and be in scope at that point.
for (const token of [
  'import { attachNative } from "./native.js";',
  'ctx.inject(["dshGo"], (native) => {',
  "attachNative(native.dshGo, { settings, controller, ctx, runCompaction });",
  "const runCompaction = async ("
]) {
  if (!source.includes(token)) throw new Error(`missing ${token}`);
}
// The registration must come after `runCompaction` is defined, or the closure
// captures the temporal dead zone.
const defineAt = source.indexOf("const runCompaction = async (");
const useAt = source.indexOf("attachNative(native.dshGo, {");
if (defineAt < 0 || useAt < 0 || defineAt > useAt) throw new Error("runCompaction must be defined before the bridge uses it");

writeFileSync(FILE, source);
console.log("lib/index.js: dsh-go bridge wired");
