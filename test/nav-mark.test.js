/**
 * The compaction mark is the one glyph both the composer popup and the settings
 * nav draw, so it has two things worth pinning: it must stay DeepSeek Harness's
 * own `IconCompactOutline` artwork, and it must follow the `size` the settings
 * nav hands its icon slot.
 *
 * This replaces the older `nav-icon.test.js`, which asserted a CSS mask painted
 * over the shell's fallback gear. That mask could never hide the gear — the shell
 * wraps it in a span, so `[data-marker] > svg` never matched — and the plugin now
 * registers `settings.section.icon` instead, which makes the shell render this
 * component in place of its fallback. The geometry checks moved here with it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const bundle = readFileSync(join(root, "lib", "client.js"), "utf8");

/** The React surface the bundle touches at load time, and nothing more. */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  Fragment: Symbol("Fragment"),
  Component: class {
    constructor(props) { this.props = props; this.state = {}; }
    setState(next) { Object.assign(this.state, next); }
  },
  useRef: (value) => ({ current: value }),
  useState: (value) => [typeof value === "function" ? value() : value, () => {}],
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  useContext: () => ({})
};

/** Run the built bundle far enough to hand back its exported components. */
function loadComponents() {
  let registered;
  const run = new Function("window", "document", "require", "fetch", bundle);
  const resolve = (specifier) => {
    if (specifier === "react") return reactStub;
    if (specifier === "react-dom") return { createPortal: (node) => node };
    if (specifier === "react/jsx-runtime") return { jsx: () => null, jsxs: () => null, Fragment: Symbol("Fragment") };
    throw new Error(`unavailable module: ${specifier}`);
  };
  run(
    { __ModuleLoader__: { load: (definition) => { registered = definition; } } },
    { querySelector: () => null, createElement: () => ({ dataset: {}, textContent: "" }), head: { appendChild: () => {} } },
    resolve,
    () => Promise.reject(new Error("fetch is not used by the mark"))
  );
  assert.ok(registered?.factory, "the bundle must register a module factory");
  return registered.factory(resolve);
}

const exports = loadComponents();

/** Serialize one render so the svg attributes can be matched as text. */
function render(props) {
  return JSON.stringify(exports.FoldBoltIcon(props));
}

test("the mark keeps the official IconCompactOutline artwork", () => {
  const tree = render({});

  // The 16-unit canvas and `currentColor` are the package's own choices; a
  // 24-unit box scales this artwork wrong.
  assert.match(tree, /"viewBox":"0 0 16 16"/);
  assert.match(tree, /currentColor/);
  // The one path that makes this the official mark rather than something merely
  // circular: the three-quarter arc starting at the top.
  assert.match(tree, /M8 1\.5C8\.85359 1\.5/);
  // And its faint backing ring.
  assert.match(tree, /"opacity":0\.35/);
});

test("the mark follows the size its caller asks for", () => {
  // The settings nav renders the icon slot with `{ size: 16 }`; the panel titles
  // take the default. Both must land on the svg itself, not on a wrapper.
  assert.match(render({}), /"width":16,"height":16/);
  assert.match(render({ size: 20 }), /"width":20,"height":20/);
  assert.match(render({ size: 16, active: true }), /"width":16,"height":16/);
});
