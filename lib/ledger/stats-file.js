/**
 * Durable storage for the diagnostics counters.
 *
 * The counters in `hook.js` are in-memory on purpose — they answer "did this
 * strategy run during this Host?" — but that made every reading disappear on
 * restart, so a user could never tell whether a setting had *ever* worked. This
 * module adds the other half: the same block, written to one JSON file and read
 * back at startup.
 *
 * Where the file lives: `$DSH_HOME/compact-manager-stats.json`, falling back to
 * `~/.dsh/...` when the variable is unset. Deliberately NOT inside the profile
 * directory: the profile is the user's patch layer, checked into nothing, and a
 * counter cache appearing in it would be indistinguishable from configuration
 * they wrote.
 *
 * Failure policy — every read and write is best-effort:
 *
 * - A corrupt or unreadable file must never stop the plugin from loading. Bad
 *   JSON is reported once through `onError` and treated as "no history yet",
 *   which is the state a first run is already in.
 * - A failed write must never fail the compaction that triggered it. Losing a
 *   counter is cosmetic; throwing out of `noteFold` would break a fold that had
 *   already succeeded.
 *
 * Writes are debounced and coalesced: a compaction records several counters in a
 * row (folds, model target, saved tokens), and each one would otherwise be its
 * own file rewrite. The debounce is short enough that a crash loses at most a
 * second of counting.
 *
 * @module dsh-compact-manager/ledger/stats-file
 */

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** File name inside the DSH home. Namespaced so it cannot collide with DSH's own files. */
const FILE_NAME = "compact-manager-stats.json";

/** Bumped when the on-disk shape changes incompatibly; a mismatch discards the file. */
const FORMAT = 1;

/** How long counter changes are coalesced before one write. */
const WRITE_DELAY_MS = 800;

/**
 * Resolve the stats file path.
 *
 * `DSH_HOME` wins over the home directory because a user may run DSH with an
 * overridden home; writing to `~/.dsh` then would split the counters across two
 * locations and the pane would show only one of them.
 *
 * @returns the absolute path of the stats file.
 */
export function statsPath() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, FILE_NAME);
}

/**
 * Read the stored counters.
 *
 * @param options - `{ path?, onError? }`; `path` is a test seam.
 * @returns the stored counter block, or `null` when there is no usable history
 *   (missing file, unparsable JSON, wrong format, or wrong shape).
 */
export async function readStats(options = {}) {
  const file = options.path ?? statsPath();
  const onError = options.onError;
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    // A missing file is the normal first-run case, not an error worth reporting.
    if (error?.code !== "ENOENT") onError?.(error);
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    // Corrupt JSON is reported but not fatal: the counters rebuild from zero and
    // the next write replaces the unreadable file.
    onError?.(error);
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (parsed.format !== FORMAT) return null;
  const counters = parsed.counters;
  if (!counters || typeof counters !== "object" || Array.isArray(counters)) return null;
  return counters;
}

/**
 * Write the counters, replacing the file atomically.
 *
 * The write goes to a sibling temp file and is renamed into place: a Host killed
 * mid-write then leaves either the previous file or the new one, never a
 * half-written document that the next startup would discard as corrupt.
 *
 * @param counters - the block to store.
 * @param options - `{ path? }`; `path` is a test seam.
 * @throws when the write or rename fails, so the caller can report it.
 */
export async function writeStats(counters, options = {}) {
  const file = options.path ?? statsPath();
  const body = JSON.stringify({ format: FORMAT, counters }, null, 2) + "\n";
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, body, "utf8");
  await rename(temp, file);
}

/** Remove the stored file. Absence is success. */
export async function removeStats(options = {}) {
  const file = options.path ?? statsPath();
  try {
    await unlink(file);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

/**
 * Build a debounced writer around `snapshot`.
 *
 * Returned `flush()` forces a write and is used when the Host disposes the
 * plugin: without it the last debounce window would be lost on every restart,
 * which is exactly the reading a user checking "did it work?" cares about.
 *
 * @param snapshot - zero-argument function returning the current counters.
 * @param options - `{ path?, onError?, delayMs? }`.
 * @returns `{ save(), flush(), dispose() }`.
 */
export function createStatsWriter(snapshot, options = {}) {
  const delay = options.delayMs ?? WRITE_DELAY_MS;
  let timer;
  let disposed = false;

  const writeNow = async () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    try {
      await writeStats(snapshot(), options);
    } catch (error) {
      // Counters are cosmetic: a failed write must not escape into the call site
      // that recorded the counter, because that call site is a completed
      // compaction whose success the user already saw.
      options.onError?.(error);
    }
  };

  return {
    /** Ask for a write soon; repeated calls within the window collapse into one. */
    save() {
      if (disposed) return;
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void writeNow();
      }, delay);
      // Do not keep the process alive just to flush a counter.
      timer.unref?.();
    },
    /** Write immediately and await it. */
    async flush() {
      if (disposed) return;
      await writeNow();
    },
    /** Stop accepting writes. Used on plugin disposal, after a final flush. */
    dispose() {
      disposed = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }
  };
}
