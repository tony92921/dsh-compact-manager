#!/usr/bin/env node
/**
 * Build `lib/client.js` for dsh-compact-manager.
 *
 * The browser half ships as one file: `window.__ModuleLoader__.load({ factory })`
 * registers exactly one module per call, so the saviour ring/meter/satellite
 * primitives are inlined rather than imported.
 *
 * Output order:
 *   1. module wrapper, with react / react-dom supplied by the loader
 *   2. vendored dsh-compact-saviour 0.2.8 primitives (MIT) + its stylesheet
 *   3. stylesheet from tools/style.js
 *   4. the merged footer, settings page and slot registration (tools/client-app.js)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (path) => readFileSync(path, "utf8");

const primitives = read(join(root, "lib/client-vendor/saviour-ui.js"))
  // Drop the extraction banner: the build output carries its own provenance note.
  .replace(/^\/\*\*[\s\S]*?\*\/\n\n/, "")
  // The wrapper below already declares these; the vendored chunk kept its own
  // copies from inside the original factory. Aliases keep the rest of the chunk
  // (which refers to `react`, `react_dom`, `react_jsx_runtime`) working.
  .replace(/^\t\tlet react = require\("react"\);\n/m, "\t\tconst react = React;\n")
  .replace(/^\t\tlet react_dom = require\("react-dom"\);\n/m, "\t\tconst react_dom = ReactDOM;\n")
  .replace(/^\t\tlet react_jsx_runtime = require\("react\/jsx-runtime"\);\n/m, "\t\tconst react_jsx_runtime = jsxRuntime;\n");

/**
 * Compatibility fixes for the vendored `context-elements.ts`.
 *
 * The vendored copy stays faithful to dsh-compact-saviour — tools/extract-vendor.mjs
 * cuts it out by line number, so a hand edit there would be lost on the next
 * upgrade. Patches that track a harness change therefore live here: each asserts
 * its own match, so an upstream restyle fails the build instead of silently
 * shipping the broken lookup.
 */
const VENDOR_PATCHES = [
  {
    // DSH 0.3.0 does not portal the context popup to `body` directly. Its
    // `useDocumentPortal` appends a `[data-document-portal]` wrapper — a direct
    // body child — and portals the dialog *inside* that wrapper. Scanning
    // `body.children` therefore never sees the dialog: the wrapper carries no
    // `role="dialog"`, `isContextPanel` rejects it, the candidate list is empty,
    // and `contextPanel` returns undefined. The footer then has no parent to
    // attach to and the manual compaction buttons never render, with no error
    // anywhere. Query the dialog role through the whole body instead of its
    // immediate children, which holds for both the direct-child layout and the
    // wrapped one.
    from: '[...doc.body.children].filter((element) => element instanceof HTMLElement && isContextPanel(element))',
    to: '[...doc.body.querySelectorAll("[role=\\"dialog\\"]")].filter((element) => element instanceof HTMLElement && isContextPanel(element))'
  }
];
let patchedPrimitives = primitives;
for (const patch of VENDOR_PATCHES) {
  if (!patchedPrimitives.includes(patch.from)) {
    throw new Error(`vendor patch target missing (upstream changed): ${patch.from.slice(0, 80)}`);
  }
  patchedPrimitives = patchedPrimitives.replace(patch.from, patch.to);
}

const saviourCss = read(join(root, "lib/client-vendor/saviour.css.js"))
  .replace(/^\/\*\*[\s\S]*?\*\/\n/, "")
  .replace(/^export const saviourCss = /, "")
  .replace(/;\n$/, "");

/**
 * Dead rules from the vendored stylesheet.
 *
 * The vendored copy stays faithful to dsh-compact-saviour — tools/extract-vendor.mjs
 * cuts it out by line number, so a hand edit there would be lost on the next
 * upgrade. The rules that only served the removed long-press gesture and the
 * removed hint line are therefore dropped here instead: the hold ring, its charge
 * animation, and `.dsh-cs-hint`. Each pattern asserts its own presence, so an
 * upstream restyle fails the build loudly rather than silently shipping dead CSS.
 */
const DEAD_CSS = [
  ".dsh-cs-hint{text-align:center;color:var(--dsw-alias-label-tertiary,#8a9099);font-size:10px;line-height:1.5}",
  ".dsh-cs-hold{opacity:0;transform:rotate(-90deg)}",
  ".dsh-cs-hold circle{fill:none;stroke:currentColor;stroke-width:1.8px;stroke-linecap:round;stroke-dasharray:1;stroke-dashoffset:1px}",
  "[data-cs-holding] .dsh-cs-hold{opacity:1}",
  "[data-cs-holding] .dsh-cs-hold circle{animation:.65s linear forwards dsh-cs-charge}",
  "@keyframes dsh-cs-charge{to{stroke-dashoffset:0}}",
  "[data-cs-holding] .dsh-cs-hold circle{stroke-dashoffset:.25px;animation:none}"
];
let trimmedCss = saviourCss;
for (const rule of DEAD_CSS) {
  if (!trimmedCss.includes(rule)) throw new Error(`dead CSS rule not found (upstream changed): ${rule.slice(0, 60)}`);
  trimmedCss = trimmedCss.replace(rule, "");
}
if (trimmedCss.includes("data-cs-holding")) throw new Error("a hold-ring rule survived the strip");

const ledgerCss = read(join(here, "style.js"))
  .replace(/^\/\*\*[\s\S]*?\*\/\n\n/, "")
  .replace(/^export const LEDGER_CSS = /, "")
  .replace(/;\n$/, "");

// Inject translated copy without modifying the extractable vendor snapshot.
function patchPrimitive(pattern, replacement) {
  if (!pattern.test(patchedPrimitives)) throw new Error(`vendored i18n anchor not found: ${pattern}`);
  patchedPrimitives = patchedPrimitives.replace(pattern, replacement);
}
patchPrimitive(/update\(phase\) \{(?=\s+this\.button\.classList\.add\("dsh-cs-ring"\))/, "update(phase, title) {");
patchPrimitive(/^\s*const title = phase === "running"[^\n]+\n/m, "\n");
patchPrimitive(/const COPY = \{\n[\s\S]+?\n\s*\};\n(?=\s*\/\*\* Waiting copy)/, "");
patchPrimitive(/function WaitingCopy\(\{ stage \}\)/, "function WaitingCopy({ phrases })");
patchPrimitive(/^\s*const phrases = COPY\[stage\];\n/m, "\n");

const webMessages = Object.fromEntries(["en", "zh"].map((locale) => [
  locale, JSON.parse(read(join(root, "lib/locale-web", `${locale}.json`)))
]));
const locale = read(join(root, "lib/locale.js")).replace(/^export /gm, "");
const clientLocale = read(join(here, "client-locale.js"));
const app = read(join(here, "client-app.js"));

const out = `/**
 * dsh-compact-manager — browser half.
 *
 * The ring control, meter bridge and satellite animation are vendored from
 * dsh-compact-saviour 0.2.8 (MIT); the fold algorithm comes from
 * dsh-ledger-compact 0.13.4. Everything else is this plugin's own. See NOTICE.
 *
 * Generated by tools/build-client.mjs from tools/client-*.js, tools/style.js,
 * and the locale resources. Rebuild with \`npm run build\`.
 */
window.__ModuleLoader__.load({
\tid: "dsh-compact-manager",
\tfactory: (require) => {
\t\tvar module = { exports: {} };
\t\tvar exports = module.exports;
\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
\t\tlet React = require("react");
\t\tlet ReactDOM = require("react-dom");
\t\tlet jsxRuntime = require("react/jsx-runtime");

${nest(patchedPrimitives, 2)}

\t\t//#region styles
\t\tconst CSS = ${trimmedCss} + ${ledgerCss};
\t\t//#endregion

\t\tconst WEB_MESSAGES = ${JSON.stringify(webMessages)};
${nest(locale, 2)}
${nest(clientLocale, 2)}
${nest(app, 2)}

\t\treturn module.exports;
\t}
});
`;

writeFileSync(join(root, "lib/client.js"), out);
console.log(`lib/client.js: ${out.split("\n").length} lines, ${Buffer.byteLength(out)} bytes`);

/** Nest a chunk so the bundle stays readable. */
function nest(text, levels) {
  const pad = "\t".repeat(levels);
  return text
    .split("\n")
    .map((line) => (line.trim() ? pad + line : line))
    .join("\n");
}
