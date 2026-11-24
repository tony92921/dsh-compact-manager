/**
 * One-off patch: factor the command's compaction body into a shared `runCompaction`
 * so the native (dsh-go) bridge can call the same code instead of a copy.
 *
 * Assertion-based like the other tools: every replacement must hit exactly once,
 * and the tokens the command path still needs are checked afterwards.
 */
import { readFileSync, writeFileSync } from "node:fs";

const FILE = new URL("../lib/index.js", import.meta.url);
let source = readFileSync(FILE, "utf8");

const count = (needle) => source.split(needle).length - 1;

/** Replace exactly one occurrence, or fail loudly. */
function swap(from, to, label) {
  const hits = count(from);
  if (hits !== 1) throw new Error(`${label}: expected 1 hit, found ${hits}`);
  source = source.replace(from, to);
}

// The command handler inlined: parse → choose engine → runMaintenance → format the
// result text. The native buttons need steps 2–4 with an agent they look up from
// the session id, so the shared part becomes a function both callers use.
const inline = `      const live = settings.get();
      const engine = controller.chooseFor(live, parsed.engine);
      try {
        const agent = invocation.agent;
        const result = await agent.runMaintenance((agentSignal) => {
          const signal = AbortSignal.any([invocation.signal, agentSignal]);
          return engine === "ledger"
            ? controller.mechanical(agent, signal, invocation.commandId, { owner: null, replaced: live.replaceDefault })
            : controller.rescue(agent, controller.binding(agent), controller.configured(live), signal, true, undefined, invocation.commandId);
        });
        if (result === null || result === undefined) {
          return { kind: "success", text: engine === "ledger" ? "暂无可折页的历史。" : "暂无可压缩的历史。" };
        }
        if (engine !== "ledger") {
          const items = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0;
          const tokens = Number(result.shadowedTokenCount) || 0;
          return {
            kind: "success",
            text: \`已压缩 \${items} 条历史（约 \${formatTokenCount(tokens)} tokens）· 引擎: \${result.model ? result.provider + "/" + result.model : "Saviour"}\`,
            sourceEventSeq: result.summarySeq
          };
        }
        const notice = formatFoldNotice(result);
        return { kind: "success", text: notice, sourceEventSeq: result.summarySeq };
      } catch (error) {
        if (invocation.signal.aborted) return { kind: "error", text: "压缩已取消。" };
        if (isManualCompactionError(error)) return expectedFailure(error);
        throw error;
      }`;

swap(inline, `      return runCompaction({
        agent: invocation.agent,
        engine: parsed.engine,
        signal: invocation.signal,
        commandId: invocation.commandId
      });`, "command handler body");

// Insert the shared function just before the command handler's `active` set.
const anchor = `  const active = new Set();
  const handler = (invocation) => {`;

swap(anchor, `  /**
   * Run one compaction and turn the outcome into text.
   *
   * Shared by the \`/compact-manager\` command and the native (dsh-go) buttons: both
   * need the same engine choice, the same maintenance turn and the same summary
   * line, and a second copy would drift the moment either path gained a case.
   * Returns \`{ kind, text }\` rather than throwing for anything the user caused.
   *
   * @param engine  "ledger" for the mechanical fold, anything else for the model
   *                path — already resolved by \`chooseFor\`, so an override wins.
   */
  const runCompaction = async ({ agent, engine, signal: outer, commandId }) => {
    const live = settings.get();
    const chosen = controller.chooseFor(live, engine);
    try {
      const result = await agent.runMaintenance((agentSignal) => {
        const signal = outer ? AbortSignal.any([outer, agentSignal]) : agentSignal;
        return chosen === "ledger"
          ? controller.mechanical(agent, signal, commandId, { owner: null, replaced: live.replaceDefault })
          : controller.rescue(agent, controller.binding(agent), controller.configured(live), signal, true, undefined, commandId);
      });
      if (result === null || result === undefined) {
        return { kind: "success", text: chosen === "ledger" ? "暂无可折页的历史。" : "暂无可压缩的历史。" };
      }
      if (chosen !== "ledger") {
        const items = Array.isArray(result.shadowedSeqs) ? result.shadowedSeqs.length : 0;
        const tokens = Number(result.shadowedTokenCount) || 0;
        return {
          kind: "success",
          text: \`已压缩 \${items} 条历史（约 \${formatTokenCount(tokens)} tokens）· 引擎: \${result.model ? result.provider + "/" + result.model : "Saviour"}\`,
          sourceEventSeq: result.summarySeq
        };
      }
      const notice = formatFoldNotice(result);
      return { kind: "success", text: notice, sourceEventSeq: result.summarySeq };
    } catch (error) {
      if (outer?.aborted) return { kind: "error", text: "压缩已取消。" };
      if (isManualCompactionError(error)) return expectedFailure(error);
      throw error;
    }
  };

  const active = new Set();
  const handler = (invocation) => {`, "insert runCompaction");

// The command still parses and short-circuits before running; make sure those
// branches survived the swap and that the new helper is actually referenced.
for (const token of [
  'parsed.op === "error"',
  'parsed.op === "status"',
  "runCompaction({",
  "controller.chooseFor(live, engine)",
  "isManualCompactionError(error)",
  "formatFoldNotice(result)"
]) {
  if (!source.includes(token)) throw new Error(`lost ${token}`);
}

writeFileSync(FILE, source);
console.log("lib/index.js: command body extracted into runCompaction");
