/**
 * dsh-go (Android native) bridge.
 *
 * The native client cannot host a node inside its own context popup: the web
 * client appends a portal into the ring's panel, which is a piece of DOM, but the
 * native panel is a Flutter widget with no plugin extension point. What the native
 * side offers instead is a composer action row and a panel of its own.
 *
 * So the same three things the web footer shows — the two choices and the result —
 * are arranged here as one 压缩 action that opens a panel holding both choices and
 * the outcome of the last run. The panel reads and writes the same settings and
 * calls the same `runCompaction` the `/compact-manager` command uses; nothing about
 * compaction itself is duplicated.
 */

import { formatMessage, LOCALE_PREFERENCES, resolveLocale } from "./locale.js";
import { nativeMessages } from "./native-messages.js";

/** The two engines, in the order the web footer shows them. */
const CHOICES = [
  {
    id: "model",
    icon: "robot",
    // `undefined` lets `chooseFor` apply the configured engine; "ledger" overrides.
    engine: undefined
  },
  {
    id: "fold",
    icon: "bolt",
    engine: "ledger"
  }
];

const runningKey = (which) => which === "fold" ? "runningFold" : "runningModel";
const languageLabel = (preference, t) => preference === "auto" ? t("auto") : preference === "zh" ? "简体中文" : "English";

/**
 * Register the native half.
 *
 * @param dshGo   the `dshGo` service from the injected scoped ctx
 * @param deps    `{ settings, controller, ctx, runCompaction }` — the host objects
 *                the panel needs. Passed in rather than imported so this module
 *                stays free of the plugin's internal wiring.
 */
export function attachNative(dshGo, { settings, controller, ctx, runCompaction }) {
  const localeFor = () => settings.getLocale?.() ?? resolveLocale(settings.get().locale);
  const translate = (locale) => (key, params) => formatMessage(nativeMessages[locale][key], params);

  /** Last outcome per session, so reopening the panel shows what happened. */
  const outcomes = new Map();
  /** Bumped on every state change, so a subscribed panel knows to re-read. */
  const revisions = new Map();
  /** Per-session wake-ups of the panel's data feed. */
  const pumps = new Map();

  /** Announce a state change to the open panel for this session. */
  const bump = (sessionId) => {
    const key = String(sessionId ?? "");
    revisions.set(key, (revisions.get(key) ?? 0) + 1);
    dshGo.refresh("compact-panel", { sessionId });
    pumps.get(key)?.();
  };

  /** Look the agent up from the session, then reuse the command's body. */
  const run = async (scope, engine, signal) => {
    const sessionId = scope?.sessionId;
    const agent = sessionId ? ctx.agents.get(sessionId) : undefined;
    const locale = localeFor();
    if (!agent) return { kind: "error", text: translate(locale)("noContext"), noContext: true };
    outcomes.set(sessionId, { running: engine === "ledger" ? "fold" : "model" });
    bump(sessionId);
    try {
      const outcome = await runCompaction({ agent, engine, signal, locale });
      outcomes.set(sessionId, { outcome });
      return outcome;
    } catch (error) {
      const outcome = { kind: "error", text: error instanceof Error ? error.message : String(error) };
      outcomes.set(sessionId, { outcome });
      return outcome;
    } finally {
      bump(sessionId);
    }
  };

  /** Group thousands the way the web footer does, so both read alike. */
  const count = (n) => String(Math.max(0, Math.round(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

  /**
   * The measured before/after, when the controller has one.
   *
   * The web footer prints `${before}K → ${after}K` next to the job message, and
   * these are the very same numbers (`job.view.beforeTokens/afterTokens`), so the
   * native panel can show the identical sentence instead of a summary of it.
   */
  const effect = (scope) => {
    const sessionId = scope?.sessionId;
    const agent = sessionId ? ctx.agents.get(sessionId) : undefined;
    if (!agent) return undefined;
    const job = controller.job?.(agent)?.view;
    if (!job || job.beforeTokens === undefined || job.afterTokens === undefined) return undefined;
    const before = job.beforeTokens;
    const after = job.afterTokens;
    const saved = before - after;
    return {
      phase: job.phase,
      before,
      after,
      saved,
      // The footer abbreviates to whole thousands; below 1000 that would print
      // "0K", so small runs get the exact count instead.
      headline: before >= 1000 || after >= 1000
        ? `${Math.round(before / 1000)}K → ${Math.round(after / 1000)}K`
        : `${count(before)} → ${count(after)}`,
      percent: before > 0 ? Math.max(0, Math.round((saved / before) * 100)) : 0
    };
  };

  /** The whole panel: the result (or progress), the two buttons, and the settings. */
  const view = (scope) => {
    const t = translate(localeFor());
    const state = outcomes.get(scope?.sessionId) || {};
    const running = state.running;
    const children = [];

    // A result sits above the buttons so it stays visible after the run, which is
    // the one thing the native path must not lose relative to the web footer.
    if (running) {
      children.push({
        type: "callout",
        tone: "info",
        text: t(runningKey(running))
      });
    } else if (state.outcome) {
      children.push({
        type: "callout",
        tone: state.outcome.kind === "error" ? "bad" : "good",
        text: state.outcome.text
      });
    }

    // The measured effect, as the web footer shows it: the same before → after
    // line plus the share that was released. Only a finished run has both
    // numbers; while running the callout above already says what is happening.
    const measured = running ? undefined : effect(scope);
    if (measured && measured.phase === "done") {
      children.push({
        type: "keyValue",
        items: [
          [t("before"), `${count(measured.before)} tokens`],
          [t("after"), `${count(measured.after)} tokens`],
          [t("result"), t("savings", measured)]
        ]
      });
      if (measured.before > 0) {
        children.push({
          type: "progress",
          value: Math.min(100, Math.max(0, Math.round((measured.after / measured.before) * 100))),
          max: 100,
          label: t("retained", { after: count(measured.after), before: count(measured.before) })
        });
      }
    }

    for (const choice of CHOICES) {
      children.push({
        type: "actions",
        items: [{
          label: t(choice.id),
          action: choice.id,
          icon: choice.icon,
          style: choice.id === "model" ? "primary" : "plain"
        }]
      });
      children.push({ type: "text", tone: "muted", text: t(choice.id + "Note") });
    }

    const live = settings.get();
    const engine = controller.chooseFor(live, undefined);
    children.push({
      type: "keyValue",
      items: [
        [t("engine"), t(engine === "ledger" ? "mechanicalEngine" : "modelEngine")],
        [t("mode"), t(live.mode === "direct" ? "direct" : "rescue")],
        [t("confirm"), t(live.confirmFold ? "confirmOn" : "confirmOff")]
      ]
    });

    if (typeof settings.setLocale === "function") {
      const preference = live.locale ?? "auto";
      children.push({ type: "keyValue", items: [[t("language"), languageLabel(preference, t)]] });
      children.push({ type: "actions", items: LOCALE_PREFERENCES.map((value) => ({
        label: languageLabel(value, t), action: "locale-" + value, style: value === preference ? "primary" : "plain"
      })) });
    }

    return { v: 1, type: "stack", title: t("title"), children };
  };

  dshGo.panel("compact-panel", {
    view,
    /**
     * Subscribe so `refresh` reaches an open panel.
     *
     * The App only follows a panel's changes when the bridge reports the panel as
     * live, and a panel is live only when it registered a `data` function
     * (routes.js: `live = !feed.stopped`). Without this the refresh in `result`
     * lands nowhere and the before/after numbers would not appear until the user
     * closed and reopened the panel. The payload is just the run state, so the
     * notification is what matters; `view` still reads the numbers itself.
     */
    data: (scope, emit) => {
      const sessionId = scope?.sessionId;
      const publish = () => {
        const state = outcomes.get(sessionId) || {};
        emit({ running: state.running ?? null, done: Boolean(state.outcome) });
      };
      publish();
      // `run` bumps this session's revision when it starts and when it lands; the
      // App re-reads the view on each new revision, which is what makes the
      // before/after numbers appear while the panel is open. Only two bumps per
      // run, so nothing here polls.
      const key = String(sessionId ?? "");
      const seen = { rev: revisions.get(key) ?? 0 };
      pumps.set(key, () => {
        const rev = revisions.get(key) ?? 0;
        if (rev === seen.rev) return;
        seen.rev = rev;
        publish();
      });
      return () => pumps.delete(key);
    },
    actions: Object.fromEntries([
      ...CHOICES.map((choice) => [
        choice.id,
        (scope) => ({
          // The bridge caps a handler at 3 s and a compaction takes far longer, so
          // the click returns a deferred effect and the panel refreshes when it lands.
          pending: { label: translate(localeFor())(runningKey(choice.id)), timeoutMs: 60_000 },
          result: async (signal) => {
            const outcome = await run(scope, choice.engine, signal);
            return outcome.kind === "error"
              ? { toast: outcome.noContext ? outcome.text : translate(localeFor())("failed"), refresh: true }
              : { toast: translate(localeFor())("done"), refresh: true };
          }
        })
      ]),
      ...(typeof settings.setLocale === "function" ? LOCALE_PREFERENCES.map((value) => [
        "locale-" + value,
        async (scope) => {
          try {
            await settings.setLocale(value);
            bump(scope?.sessionId);
            return { toast: translate(localeFor())("languageSaved"), refresh: true };
          } catch (error) {
            return { toast: translate(localeFor())("languageSaveError", { error: error?.message ?? String(error) }) };
          }
        }
      ]) : [])
    ])
  });

  // One composer action, not two: the native row is shared by every installed
  // plugin, and putting the choice here means the result can be shown beside it.
  dshGo.on("compact", () => ({ open: "panel:compact-panel" }));
}
