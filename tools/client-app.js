/**
 * Conversation popup footer: one anchor, two manual buttons.
 *
 * The native context popup gets a footer holding both manual paths, so the fold
 * is not a separate control with its own placement and its own confirmation:
 *
 *   [ 手动模型压缩 ]      ← model path (existing behaviour, unchanged)
 *   [ 手动机械压缩 ]      ← local fold: no model, no tokens
 *
 * The native context ring keeps its pressure meter and its status animation, but
 * the long-press shortcut is gone: a 650 ms hold used to fire the model path from
 * a control whose whole job is showing the context breakdown, which is not a
 * gesture anyone could discover and it bypassed the fold's confirmation step.
 * The ring now only opens the panel, as it does natively.
 */

const PACKAGE = "dsh-compact-manager";
const ENDPOINT = "/api/dsh-compact-manager/v1";
/** How long an armed confirmation stays armed before it decays back to idle. */
const ARM_MS = 4000;

const h = React.createElement;

class CompactApiError extends Error {
  constructor(key, params) {
    super(key);
    this.copy = { key, params };
  }
}

// Keep async copy as keys until render, so existing notices follow locale changes.
// Host and provider error details are already display text, not translation keys.
function compactErrorCopy(error, fallbackKey) {
  if (error instanceof CompactApiError) return error.copy;
  if (fallbackKey && !error?.message) return { key: fallbackKey };
  return { text: error instanceof Error ? error.message : String(error) };
}

function renderCompactCopy(t, copy) {
  if (!copy || typeof copy === "string") return copy;
  if (copy.detail) return t(copy.key, { detail: renderCompactCopy(t, copy.detail) });
  return copy.key ? t(copy.key, copy.params) : copy.text;
}

/** JSON helper over the plugin's own HTTP route. */
async function api(params = "", data, signal) {
  const query = new URLSearchParams(params);
  const response = await fetch(ENDPOINT + "?" + query, {
    credentials: "same-origin",
    signal,
    ...(data ? {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data)
    } : {})
  });
  const text = await response.text();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CompactApiError("apiNotReady", { status: response.status });
  }
  if (!response.ok) {
    if (value?.error != null) throw new Error(value.error);
    throw new CompactApiError("apiHttpError", { status: response.status });
  }
  return value;
}

// ---------------------------------------------------------------------------
// Conversation popup
// ---------------------------------------------------------------------------

/**
 * Zero-layout anchor that scopes the native ring gesture, its status animation
 * and the popup footer. The ring, the meter and the footer are all owned by the
 * harness DOM, so this component keeps a portal target instead of rendering the
 * popup itself.
 */
function PopupBridge({ sessionId }) {
  const anchor = React.useRef(null);
  const [footer, setFooter] = React.useState(null);
  const [state, setState] = React.useState(undefined);
  const [error, setError] = React.useState("");
  const [sending, setSending] = React.useState(false);
  const posting = React.useRef(false);
  const act = React.useRef(async () => {});
  const latest = React.useRef(undefined);
  const syncMeter = React.useRef(() => {});

  React.useEffect(() => {
    const abort = new AbortController();
    let timer;
    let revision = 0;
    let connectionError = "";
    setState(undefined);
    latest.current = undefined;
    setError("");
    setSending(false);
    posting.current = false;
    const update = (value) => {
      latest.current = value;
      setState(value);
      syncMeter.current();
    };
    act.current = async (action) => {
      if (posting.current || abort.signal.aborted) return;
      posting.current = true;
      revision++;
      setSending(true);
      setError("");
      syncMeter.current();
      try {
        const value = await api("", { action, sessionId }, abort.signal);
        // POST acknowledges a job without remeasuring context. Keep the last
        // same-session reading until GET replaces it, avoiding an 8M flash.
        if (!abort.signal.aborted) update({ ...value, context: value.context ?? latest.current?.context });
      } catch (error) {
        if (!abort.signal.aborted) setError(compactErrorCopy(error));
      } finally {
        if (!abort.signal.aborted) {
          posting.current = false;
          revision++;
          setSending(false);
          syncMeter.current();
        }
      }
    };
    const poll = async () => {
      const started = revision;
      try {
        const value = await api(`?sessionId=${encodeURIComponent(sessionId)}`, undefined, abort.signal);
        if (!abort.signal.aborted && started === revision && !posting.current) {
          update(value);
          const previous = connectionError;
          setError((current) => (current === previous ? "" : current));
          connectionError = "";
        }
      } catch (error) {
        if (!abort.signal.aborted) {
          connectionError = compactErrorCopy(error);
          setError(connectionError);
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(poll, 1000);
    };
    void poll();
    return () => {
      abort.abort();
      clearTimeout(timer);
      act.current = async () => {};
    };
  }, [sessionId]);

  React.useEffect(() => {
    const root = anchor.current && contextRoot(anchor.current);
    if (!root) return;
    let owned = null;
    let observedPanel;
    const meter = new MeterBridge();
    let control;
    const observeOptions = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-expanded", "aria-label", "aria-describedby", "stroke-dasharray", "style"]
    };
    const sync = () => {
      const ring = contextRing(root);
      const panel = contextPanel(ring);
      if (panel !== observedPanel) {
        panelObserver.disconnect();
        observedPanel = panel;
        if (panel) panelObserver.observe(panel, observeOptions);
      }
      meter.apply(ring, latest.current?.context);
      if (control?.button !== ring) {
        control?.destroy();
        control = ring ? new RingControl(ring) : undefined;
      }
      const phase = posting.current ? "sending" : latest.current?.job?.phase ?? "idle";
      const key = phase === "running" ? "ringRunning" : phase === "queued" || phase === "sending" ? "ringQueued" : "ringIdle";
      control?.update(phase, readCompactLocale().t(key));
      if (owned && owned.parentElement === panel) {
        // The optional breakdown can arrive after the portal footer. React
        // appends its new rows last; keep our action beneath those native rows.
        if (panel && panel.lastElementChild !== owned) panel.append(owned);
        return;
      }
      owned?.remove();
      owned = null;
      if (panel && !panel.querySelector("[data-compact-saviour]")) {
        owned = document.createElement("div");
        owned.dataset.compactSaviour = "footer";
        owned.className = "dsh-cs-footer";
        panel.append(owned);
      }
      setFooter(owned);
    };
    const observer = new MutationObserver(sync);
    const panelObserver = new MutationObserver(sync);
    const portals = new MutationObserver(sync);
    observer.observe(root, observeOptions);
    // Only direct body children, not the streaming transcript subtree.
    portals.observe(root.ownerDocument.body, { childList: true });
    syncMeter.current = sync;
    const unsubscribe = subscribeCompactLocale(sync);
    sync();
    return () => {
      unsubscribe();
      syncMeter.current = () => {};
      observer.disconnect();
      portals.disconnect();
      panelObserver.disconnect();
      control?.destroy();
      meter.restore();
      owned?.remove();
    };
  }, [sessionId]);

  return h(React.Fragment, null,
    h("span", { ref: anchor, style: { display: "none" }, "aria-hidden": "true" }),
    footer ? react_dom.createPortal(
      h(CompactFooter, { state, sending, error, act: (action) => act.current(action) }),
      footer
    ) : null
  );
}

/**
 * The two manual buttons and the job status.
 *
 * Both buttons read the same `job` shape from the Host; they differ only in the
 * action they post and the copy they show, so one component renders both instead
 * of duplicating the progress/error/label logic.
 */
function CompactFooter({ state, sending, error, act }) {
  const { t, language } = useCompactLocale();
  const job = state?.job;
  const active = job?.phase === "queued" || job?.phase === "running";
  const current = job?.current;
  const busy = sending || active;
  const running = !sending && job?.phase === "running";
  const stage = job?.stage === "merge" ? "merge" : "compress";
  const phrases = React.useMemo(() => {
    const prefix = stage === "merge" ? "waitingMerge" : "waitingCompress";
    return [1, 2, 3, 4].map((index) => t(prefix + index));
  }, [stage, t, language]);
  const mechanical = job?.kind === "mechanical";
  const engine = state?.engine;
  // The rotating waiting copy narrates a model call. A fold is a local rewrite
  // with no stages to report, so cycling phrases over it would promise progress
  // that is not happening; it keeps the static label and the shimmer only.
  const animating = running && !mechanical;
  const label = t(sending
    ? "jobSubmitting"
    : job?.phase === "queued"
      ? "jobQueued"
      : job?.phase === "running"
        ? mechanical
          ? "jobFolding"
          : stage === "merge" ? "waitingMerge1" : "waitingCompress1"
        : "manualModel");
  const progress = !sending && job?.phase === "running" && Number.isInteger(job.completed) && Number.isInteger(job.total)
    && job.total > 1 && job.completed >= 0 && job.completed <= job.total
    ? { done: job.completed, total: job.total }
    : null;
  const noModel = state && !state.config?.model;

  // The fold discards detail irreversibly, so it can require a second click. The
  // arming resets on its own: an armed button left alone must not stay primed for
  // a click the user has forgotten about.
  const [armed, setArmed] = React.useState(false);
  const confirmFold = state?.config?.confirmFold !== false;
  const armedAt = React.useRef(0);
  React.useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(false), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  // A new job (or a different session's state) disarms the pending confirmation.
  React.useEffect(() => { setArmed(false); }, [job?.phase]);
  const foldLabel = t(armed ? "foldConfirm" : busy && mechanical ? "jobFolding" : "manualMechanical");
  const onFold = () => {
    if (sending || active) return;
    if (confirmFold && !armed) {
      armedAt.current = Date.now();
      setArmed(true);
      return;
    }
    setArmed(false);
    void act("mechanical");
  };

  return h("div", { className: "dsh-cs-content", lang: language, "data-phase": sending ? "sending" : job?.phase ?? "idle" },
    h("button", {
      className: "dsh-cs-button dsh-cs-primary dsh-cs-compact",
      type: "button",
      "aria-label": progress ? `${label} ${progress.done}/${progress.total}` : label,
      disabled: sending || !state?.available || active,
      "data-progress": progress ? "1" : undefined,
      onClick: () => void act("configured")
    },
      progress ? h("span", {
        className: "dsh-cs-bar",
        "aria-hidden": "true",
        style: { "--dsh-cs-fill": `${Math.round((progress.done / progress.total) * 100)}%` }
      }) : null,
      h("span", { className: "dsh-cs-button-status", "aria-hidden": "true" },
        animating ? h(WaitingCopy, { key: stage, phrases }) : h("span", { className: "dsh-cs-label" }, label + (busy ? "…" : "")),
        progress ? h("span", { className: "dsh-cs-progress" }, ` ${progress.done}/${progress.total}`) : null
      ),
      h("span", { className: "dsh-cs-sr-status", role: "status", "aria-live": "polite", "aria-atomic": "true" },
        label + (progress ? ` ${progress.done}/${progress.total}` : ""))
    ),
    // Second manual action: local mechanical fold. It is deliberately available
    // even when no model is configured, because that is exactly the case where a
    // local fold is the only way to shrink history at all.
    h("button", {
      className: "dsh-cs-button dsh-cs-compact dsh-cs-ledger",
      type: "button",
      "aria-label": foldLabel,
      disabled: sending || active,
      "data-armed": armed ? "1" : undefined,
      // Marks this button as the job that is running, so the stylesheet can tint
      // it without also lighting up the model button.
      "data-fold": mechanical && job?.phase === "running" ? "1" : undefined,
      title: t(armed ? "foldArmedTitle" : confirmFold ? "foldConfirmTitle" : "foldTitle"),
      onClick: onFold
    },
      h("span", { className: "dsh-cs-button-status", "aria-hidden": "true" },
        h("span", { className: "dsh-cs-label" }, foldLabel)
      ),
      h("span", { className: "dsh-cs-sr-status", role: "status", "aria-live": "polite" }, foldLabel)
    ),
    armed ? h("div", { className: "dsh-cs-status", role: "status" }, t("foldWarning")) : null,

    !busy && job?.message ? h("div", { className: "dsh-cs-status dsh-cs-job-status", role: "status" },
      h("span", null, job.message,
        job.phase === "done" && job.beforeTokens !== undefined && job.afterTokens !== undefined
          ? ` ${Math.round(job.beforeTokens / 1000)}K → ${Math.round(job.afterTokens / 1000)}K`
          : "")) : null,
    state?.context?.corrected ? h("div", { className: "dsh-cs-status" },
      t(state.context.reason === "invalid-usage" ? "contextInvalidUsage" : "contextModelChanged")) : null,
    error ? h("div", { className: "dsh-cs-error", role: "alert" }, renderCompactCopy(t, error)) : null,
    // The model button names the model path, so it never folds and this warning is
    // about the *official* fallback that takes over when no model is configured.
    // The old condition also required `engine !== "ledger"`, but `engine` is
    // `chooseFor`'s answer — already `ledger` in exactly the case that needed the
    // warning — so it could never render.
    state && noModel
      ? h("div", { className: "dsh-cs-status" }, t(engine === "ledger" ? "noModelMechanical" : "noModelFallback"))
      : null,
    state && !state.available ? h("div", { className: "dsh-cs-status" }, t("sessionUnavailable")) : null,
    job?.phase === "failed" ? h("div", { className: "dsh-cs-actions" },
      h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("configured") }, t("retryModel")),
      current ? h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("current") },
        t("useCurrentModel", { model: current.model, effort: current.reasoningEffort || t("defaultReasoning") })) : null
    ) : null,
    active || job?.phase === "failed"
      ? h("button", { className: "dsh-cs-button", disabled: sending, onClick: () => void act("cancel") }, t("cancel"))
      : null
  );
}

// ---------------------------------------------------------------------------
// Icons
// ---------------------------------------------------------------------------

/**
 * The compaction mark: DeepSeek Harness's own `IconCompactOutline`.
 *
 * Taken verbatim from `@deepseek-ai/dsh-client-ui-primitives` (`lib/index.js`,
 * `IconCompactOutlineArtwork`) rather than redrawn. Using the official artwork
 * means the settings title cannot drift from the rest of the app when the icon
 * set is revised, and it needs no style judgement: the 16-unit canvas, the 1-px
 * regular stroke, `currentColor` and the 0.35-opacity backing ring are all the
 * package's own choices.
 *
 * Two things to know about this glyph:
 *
 * 1. It is a progress ring — a faint full circle plus a three-quarter arc — not a
 *    schematic of squeezing. That is what the official icon looks like, and it
 *    reads as "work in progress", which is what a compaction is.
 * 2. It carries no `fill` parameter. The previous hand-drawn mark filled itself
 *    from the bottom to show how far a fold had got; the official artwork has no
 *    such notch, so progress is shown by the component's own animation instead.
 */
function FoldBoltIcon(props) {
  // The settings nav hands its icon slot a `size` (16 there); every other caller
  // draws it at the title size, so 16 stays the default.
  const size = props?.size ?? 16;
  return h("svg", {
    viewBox: "0 0 16 16",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true"
  },
    h("path", {
      opacity: 0.35,
      d: "M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z"
    }),
    h("path", {
      d: "M8 1.5C8.85359 1.5 9.69883 1.66813 10.4874 1.99478C11.2761 2.32144 11.9926 2.80022 12.5962 3.40381C13.1998 4.00739 13.6786 4.72394 14.0052 5.51256C14.3319 6.30117 14.5 7.14641 14.5 8"
    })
  );
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/**
 * One page for both halves.
 *
 * Tabs rather than a single long form: the two subsystems are independent (a
 * user may care only about the model, or only about ingress shaping), and the
 * saviour page was already a single screen that people learned. Splitting by
 * subsystem keeps both recognisable instead of interleaving thirteen fields.
 */
function SettingsPanel() {
  const { t, language } = useCompactLocale();
  // The trigger tab opens first: it is where the engine choice now lives, and that
  // choice decides which of the other tabs' settings can have any effect.
  const [tab, setTab] = React.useState("trigger");
  const [state, setState] = React.useState(undefined);
  const [models, setModels] = React.useState([]);
  const [efforts, setEfforts] = React.useState([]);
  const [fallbackEfforts, setFallbackEfforts] = React.useState([]);
  // Live-probe state. `probing` holds the model number currently running so the two
  // buttons can disable each other: two simultaneous probes on the same provider
  // would fight over the same rate limit and make both timings meaningless.
  const [probeSize, setProbeSize] = React.useState("tiny");
  const [sizes, setSizes] = React.useState([]);
  const [probing, setProbing] = React.useState("");
  const [probeResults, setProbeResults] = React.useState({});
  const [message, setMessage] = React.useState("");
  // Whether the status line reports a rejected write rather than an acknowledgement.
  const [messageFailed, setMessageFailed] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [health, setHealth] = React.useState(undefined);
  const [healthBusy, setHealthBusy] = React.useState(false);
  const [healthError, setHealthError] = React.useState("");
  // Clearing is irreversible and destroys history that took days to accumulate, so
  // it takes two clicks. The arming decays on its own for the same reason the fold
  // confirmation does: a primed button left alone must not fire on a later click.
  const [resetArmed, setResetArmed] = React.useState(false);
  const [resetBusy, setResetBusy] = React.useState(false);
  const resetTimer = React.useRef(undefined);
  React.useEffect(() => {
    if (!resetArmed) return;
    resetTimer.current = setTimeout(() => setResetArmed(false), ARM_MS);
    return () => clearTimeout(resetTimer.current);
  }, [resetArmed]);
  // Leaving the tab disarms: the confirmation belongs to the screen it was given on.
  React.useEffect(() => { setResetArmed(false); }, [tab]);
  const [preview, setPreview] = React.useState(undefined);
  const [previewBusy, setPreviewBusy] = React.useState(false);

  React.useEffect(() => {
    const abort = new AbortController();
    // Settings must render from the Host config alone. Waiting for every model
    // adapter to list its catalog kept the page on "正在读取设置…" forever when one
    // provider was slow or unavailable.
    api("", undefined, abort.signal).then((value) => {
      if (!abort.signal.aborted) setState(value);
    }).catch((error) => {
      if (!abort.signal.aborted) setMessage(error.message);
    });
    api("?models=1", undefined, abort.signal).then((modelList) => {
      if (abort.signal.aborted) return;
      setModels(modelList.models ?? []);
      // The Host owns the length options; the page only renders them.
      setSizes(modelList.sizes ?? []);
    }).catch((error) => {
      if (!abort.signal.aborted) setMessage(compactErrorCopy(error));
    });
    return () => abort.abort();
  }, []);

  const config = state?.config;

  React.useEffect(() => {
    const abort = new AbortController();
    setEfforts([]);
    if (config?.provider && config.model) {
      api(`?provider=${encodeURIComponent(config.provider)}&model=${encodeURIComponent(config.model)}`, undefined, abort.signal)
        .then((value) => { if (!abort.signal.aborted) setEfforts(value.efforts ?? []); })
        .catch((error) => { if (!abort.signal.aborted) setMessage(compactErrorCopy(error)); });
    }
    return () => abort.abort();
  }, [config?.provider, config?.model]);

  // Reasoning levels come per model. The fallback model can support a different set
  // than model 1, so its options are fetched separately rather than reused.
  React.useEffect(() => {
    const abort = new AbortController();
    setFallbackEfforts([]);
    if (config?.fallbackProvider && config?.fallbackModel) {
      api(`?provider=${encodeURIComponent(config.fallbackProvider)}&model=${encodeURIComponent(config.fallbackModel)}`, undefined, abort.signal)
        .then((value) => { if (!abort.signal.aborted) setFallbackEfforts(value.efforts ?? []); })
        .catch(() => { if (!abort.signal.aborted) setFallbackEfforts([]); });
    }
    return () => abort.abort();
  }, [config?.fallbackProvider, config?.fallbackModel]);

  // Every mutation goes through `patch`, which both updates the on-screen value and
  // queues the write. Keeping the two together is what makes autosave complete: a
  // control that forgot to call `queueSave` would look saved and silently not be.
  //
  // `patch` must be called with a *complete* value for whatever it changes. The Host
  // rejects half-configured model pairs, and with no Save button there is no moment
  // where "provider chosen, model not yet" could be a legitimate intermediate state —
  // so the pickers hand over provider + model + reasoning level in one call.
  //
  // `enabled` is pinned on here. The page no longer exposes it, so a config stored
  // while the old switch was off would otherwise keep the plugin out of the
  // automatic path forever — the engine choice would look applied but stay unread.
  const patch = (next) => {
    setState((value) => ({ ...value, config: { ...value.config, enabled: true, ...next } }));
    queueSave();
  };

  // --- autosave --------------------------------------------------------------
  // There is no Save button: every edit persists on its own. Four things make that
  // safe rather than sloppy:
  //
  // 1. The write is debounced. Dragging a number field or flipping three switches
  //    would otherwise fire one request per keystroke, and the Host's settings
  //    service would race its own writes. 250ms coalesces a burst and still feels
  //    immediate.
  // 2. The config is read from a ref at send time, not captured in the closure. A
  //    debounced callback closing over an old `config` would write a stale copy and
  //    silently revert whatever changed during the wait.
  // 3. Writes are serialized. The Host resolves model metadata on every save, so two
  //    overlapping requests can finish out of order and leave the older config stored.
  // 4. An edit that lands *during* a round trip must not be overwritten by that
  //    trip's response. `editSeq` is bumped by every patch; a response is only
  //    adopted when the sequence still matches the one it was sent for.
  const latest = React.useRef(undefined);
  latest.current = state?.config;
  const saveTimer = React.useRef(undefined);
  const inFlight = React.useRef(undefined);
  const editSeq = React.useRef(0);
  const noticeTimer = React.useRef(undefined);

  /** Replace the status line, and clear a success notice on its own after a moment. */
  const notice = (key, options = {}) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = undefined;
    setMessage({ key });
    setMessageFailed(false);
    if (options.fade) {
      noticeTimer.current = setTimeout(() => {
        noticeTimer.current = undefined;
        setMessage("");
      }, 2000);
    }
  };

  /**
   * Report a rejected write.
   *
   * This is the one state autosave can get wrong in a way a Save button could not:
   * the controls already show the new value, so without an error the user would
   * believe a rejected edit was stored. It stays on screen until the next edit
   * replaces it — no fade, because it is not an acknowledgement.
   */
  const warn = (error) => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    noticeTimer.current = undefined;
    setMessage({ key: "settingsSaveFailed", detail: compactErrorCopy(error) });
    setMessageFailed(true);
  };

  const persist = async () => {
    if (inFlight.current) await inFlight.current.catch(() => {});
    const config = latest.current;
    if (!config) return;
    const sentSeq = editSeq.current;
    setSaving(true);
    const run = (async () => {
      try {
        const value = await api("", { action: "settings", config });
        // Only adopt the Host's echo when nothing changed while it was in flight.
        // Adopting it unconditionally would revert a field the user edited during
        // the round trip — the exact race a Save button never had to face.
        if (editSeq.current === sentSeq) {
          setState((previous) => ({ ...previous, config: value.config }));
          notice("settingsSaved", { fade: true });
        }
      } catch (error) {
        // A rejected value must stay visible: the Host refuses half-configured model
        // pairs, and silently keeping the old value would look like the edit worked.
        warn(error);
      } finally {
        setSaving(false);
      }
    })();
    inFlight.current = run;
    try {
      await run;
    } finally {
      if (inFlight.current === run) inFlight.current = undefined;
    }
  };

  React.useEffect(() => () => {
    // An edit must not be dropped because the panel closed before the debounce fired.
    // This sends the request directly: the component is unmounting, so updating its
    // state would be pointless work.
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current);
    saveTimer.current = undefined;
    noticeTimer.current = undefined;
    const config = latest.current;
    if (config !== undefined) {
      void api("", { action: "settings", config }).catch(() => {});
    }
  }, []);

  /** Queue a write after the edits stop. */
  const queueSave = () => {
    editSeq.current += 1;
    if (noticeTimer.current !== undefined) {
      clearTimeout(noticeTimer.current);
      noticeTimer.current = undefined;
    }
    setMessage({ key: "settingsSaving" });
    if (saveTimer.current !== undefined) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      void persist();
    }, 250);
  };

  const loadHealth = () => {
    setHealthBusy(true);
    return api("?health=1").then((value) => {
      setHealth(value);
      setHealthError("");
      setHealthBusy(false);
    }, (error) => {
      setHealth(undefined);
      setHealthError(compactErrorCopy(error, "loadFailed"));
      setHealthBusy(false);
    });
  };

  /**
   * Clear every stored counter, on disk and in memory.
   *
   * The Host answers with a fresh health payload, so the pane repaints from the
   * cleared state rather than from a local guess at what zero looks like. A
   * separate reload would be a second round trip that could disagree with the
   * first if a compaction happened in between.
   */
  const resetStats = () => {
    if (resetBusy) return;
    if (!resetArmed) {
      setResetArmed(true);
      return;
    }
    setResetArmed(false);
    setResetBusy(true);
    api("", { action: "stats/reset" }).then((value) => {
      setHealth(value);
      setHealthError("");
      setResetBusy(false);
      notice("diagCleared", { fade: true });
    }, (error) => {
      setResetBusy(false);
      setHealthError(compactErrorCopy(error, "diagResetFailed"));
    });
  };

  /**
   * Load the counters when the diagnostics tab opens.
   *
   * The pane used to require a click, which meant the numbers a user looked at
   * were whatever the previous visit had left behind — and after a restart that
   * was nothing at all. Loading on entry makes the reading always match the Host.
   *
   * Keyed on `tab` so it fires once per visit, not on every re-render: `health`
   * changes on each load and would otherwise loop. The busy flag guards the
   * switch-out-and-back case, where a request is still in flight.
   */
  React.useEffect(() => {
    if (tab !== "diag" || healthBusy) return;
    void loadHealth();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadHealth is recreated per render; `tab` is the trigger
  }, [tab]);

  /**
   * Send one real request through the selected model and record what happened.
   *
   * Results are keyed by model number so both stay on screen: comparing model 1
   * against model 2 is the reason to run them in the first place, and a single
   * shared result box would erase the first as soon as the second finished.
   *
   * The elapsed time is measured by the Host, not here, so it excludes this page's
   * own round trip and can be compared across browsers and refresh rates.
   */
  const runProbe = (which) => {
    if (probing) return;
    setProbing(which);
    setProbeResults((previous) => ({ ...previous, [which]: undefined }));
    const query = new URLSearchParams({ probe: "1", model: which, size: probeSize });
    return api("?" + query.toString()).then((value) => {
      setProbeResults((previous) => ({ ...previous, [which]: value }));
      setProbing("");
    }, (error) => {
      setProbeResults((previous) => ({
        ...previous,
        [which]: { ok: false, errorCopy: compactErrorCopy(error, "probeFailed"), ms: 0 }
      }));
      setProbing("");
    });
  };

  /**
   * Render the trigger the Host would actually enforce, from the Host's own
   * resolver.
   *
   * The page must not recompute the formula locally: `threshold = min(window ×
   * ratio, window − headroom)` looks trivial, but the inputs (which model is
   * routed, what it reserves for output) live on the Host. A local copy would
   * agree until the day either side changed, and then disagree silently — the
   * page would promise a trigger the engine never uses.
   */
  const loadPreview = () => {
    if (!config) return Promise.resolve();
    setPreviewBusy(true);
    const query = new URLSearchParams({
      threshold: "1",
      ratio: String(config.thresholdRatio ?? ""),
      headroom: String(config.headroomTokens ?? ""),
      retain: String(config.retainRatio ?? "")
    });
    return api("?" + query.toString()).then((value) => {
      setPreview(value);
      setPreviewBusy(false);
    }, (error) => {
      setPreview({ errorCopy: compactErrorCopy(error, "loadFailed") });
      setPreviewBusy(false);
    });
  };

  // Refresh the preview whenever a trigger input changes, so the resolved number
  // tracks the form without a "compute" button the user could forget to press.
  React.useEffect(() => {
    if (!config) return;
    const abort = new AbortController();
    const timer = setTimeout(() => { if (!abort.signal.aborted) void loadPreview(); }, 250);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [config?.thresholdRatio, config?.headroomTokens, config?.retainRatio, config?.thresholdOverride]);

  // Every hook above has run, so an early return is safe from here on. Before the
  // first fetch resolves there is no config, and rendering the form against
  // `undefined` throws on the first field read — which React answers by
  // unmounting the section, so the settings entry disappears with no message.
  if (!config) {
    return h("div", { className: "dsh-ledger-root", lang: language },
      h("div", { className: "dsh-ledger-title" },
        h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
        h("h2", null, t("title"))),
      h("p", { className: "dsh-ledger-muted" }, t("settingsDescription")),
      h("p", { className: "dsh-ledger-muted" }, renderCompactCopy(t, message) || t("settingsLoading"))
    );
  }

  const selected = config?.model ? JSON.stringify([config.provider, config.model]) : "";
  const fallbackSelected = config?.fallbackModel
    ? JSON.stringify([config.fallbackProvider, config.fallbackModel])
    : "";

  const row = (icon, label, hint, control) => h("div", { className: "dsh-ledger-row" },
    h("div", { className: "dsh-ledger-row-head" },
      h("span", { className: "dsh-ledger-row-icon", "aria-hidden": "true" }, h(SettingIcon, { name: icon })),
      h("label", { className: "dsh-ledger-row-label" }, label),
      control
    ),
    hint ? h("p", { className: "dsh-ledger-hint" }, hint) : null
  );

  const toggle = (icon, label, hint, key) => row(icon, label, hint,
    h("input", {
      type: "checkbox",
      className: "dsh-ledger-check",
      checked: config[key] === true,
      onChange: (event) => patch({ [key]: event.target.checked })
    }));

  // `scale` is a unit, not a formatting hint: the config stores a ratio (0.9 for
  // 90%) while the field takes a percentage, so the write path divides and the
  // read path must multiply back. Showing the raw ratio is how 60 became 0.6.
  // `fallback` is already in display units, so it needs no conversion.
  const number = (icon, label, hint, key, options) => {
    const raw = Number(config?.[key]);
    const hasStored = config?.[key] !== null && config?.[key] !== undefined && Number.isFinite(raw);
    return h(NumberField, {
      icon, label, hint, options,
      value: hasStored ? (options.scale ? raw * options.scale : raw) : options.fallback,
      onCommit: (value) => patch({ [key]: options.scale ? value / options.scale : Math.round(value) })
    });
  };

  // Probe controls. Both are closures so they can read the live probe state; the
  // result renderer is shared so model 1 and model 2 always present identically.
  const probeButton = (which, label, subtitle) => h("button", {
    type: "button",
    className: "dsh-cs-button dsh-ledger-probe-btn",
    "data-running": probing === which ? "1" : undefined,
    disabled: probing !== "",
    title: subtitle,
    onClick: () => void runProbe(which)
  },
    probing === which
      ? h("span", null, t("probeTesting"))
      : h("span", null, label, h("em", { className: "dsh-ledger-probe-sub" }, subtitle))
  );

  const probeResult = (which) => {
    const result = probeResults[which];
    if (!result) return null;
    const elapsed = formatMs(result.ms, t);
    return h("div", {
      className: "dsh-ledger-probe-result",
      "data-ok": result.ok ? "1" : "0"
    },
      h("div", { className: "dsh-ledger-probe-line" },
        h("span", { className: "dsh-ledger-probe-verdict" }, t(result.ok ? "probePassed" : "probeDidNotPass")),
        result.ok ? h("span", { className: "dsh-ledger-probe-ms" }, elapsed) : null,
        result.size ? h("span", { className: "dsh-ledger-probe-dim" }, t("probeResultSize", { size: result.size })) : null
      ),
      result.ok
        ? h("div", { className: "dsh-ledger-probe-detail" },
            [
              result.inputTokens !== undefined ? t("probeInput", { tokens: result.inputTokens }) : null,
              result.outputTokens !== undefined ? t("probeOutput", { tokens: result.outputTokens }) : null,
              result.chars ? t("probeSummary", { chars: result.chars }) : null,
              result.reasoningEffort ? t("probeReasoning", { effort: result.reasoningEffort }) : null
            ].filter(Boolean).join(" · ")
          )
        : h("div", { className: "dsh-ledger-probe-detail" },
            (result.phase ? `[${result.phase}] ` : "") + (renderCompactCopy(t, result.errorCopy) || result.error || t("probeUnknownError"))
          ),
      result.ok && result.preview
        ? h("div", { className: "dsh-ledger-probe-preview" }, result.preview)
        : null
    );
  };

  // One unified prompt box: the fixed part is the read-only base prompt (plain
  // text, not a form field, so it cannot be edited) and the editable textarea
  // holds that path's own supplementary prompt. The order mirrors what is sent:
  // on the built-in path the extra text precedes DSH's instruction ("以下"), on
  // the rescue path it follows SUMMARY_PROMPT ("以上").
  const promptBox = (titleKey, labelKey, prompt, lead, field, placeholderKey, rows, editableFirst) => {
    const fixed = h("div", {
      className: "dsh-ledger-prompt-fixed",
      role: "note",
      "aria-readonly": "true",
      "aria-label": t(titleKey)
    },
      h("span", { className: "dsh-ledger-prompt-badge" }, t(titleKey)),
      h("pre", { className: "dsh-ledger-prompt-official" }, prompt)
    );
    const editable = h("div", { className: "dsh-ledger-prompt-edit" },
      h("span", { className: "dsh-ledger-prompt-badge" }, t(labelKey)),
      h("p", { className: "dsh-ledger-prompt-lead" }, lead),
      h("textarea", {
        className: "dsh-ledger-prompt-input",
        rows,
        "aria-label": t(labelKey),
        value: config?.[field] ?? "",
        placeholder: t(placeholderKey),
        onChange: (event) => patch({ [field]: event.target.value })
      })
    );
    return h("div", { className: "dsh-ledger-prompt-box" }, editableFirst ? editable : fixed, editableFirst ? fixed : editable);
  };

  const modelPane = h("div", { className: "dsh-ledger-tabpane" },
    // The engine choice moved to the trigger tab, where it decides whether the
    // threshold numbers are consulted at all. The old "启用自动压缩辅助" switch is
    // gone: it defaulted to on and only ever removed the "official summarizer alone"
    // state, which nothing else on this page could describe. `enabled` is pinned on
    // by `patch`, so a config stored with it off cannot keep the plugin out of the
    // automatic path.
    //
    // `压缩方式` is the model branch's own choice, so it is not rendered at all while
    // the engine folds. Greying it out still reserved a row for a decision that
    // cannot be made — the row is gone, not merely uneditable.
    engineChoice(config) === "ledger"
      ? h("p", { className: "dsh-ledger-muted" },
          t("modeMechanicalHint"))
      : row("replace", t("mode"),
          config?.mode === "direct"
            ? t("modeDirectHint")
            : t("modeRescueHint", { count: config?.rescueAfterFailures ?? 2 }),
          h("select", {
            className: "dsh-ledger-select",
            value: config?.mode ?? "rescue",
            onChange: (event) => patch({ mode: event.target.value })
          },
            h("option", { value: "rescue" }, t("modeRescue")),
            h("option", { value: "direct" }, t("modeDirect"))
          )),
    // The rescue count belongs to `mode: rescue` only, so it sits directly under the
    // select that chooses it, and disappears with the select it depends on.
    engineChoice(config) !== "ledger" && config?.mode !== "direct"
      ? number("gauge", t("rescueFailures"),
          t("rescueFailuresHint"),
          "rescueAfterFailures", { min: 1, max: 5, step: 1, suffix: t("rescueCountUnit"), fallback: 2 })
      : null,
    row("bolt", t("backupModel1"),
      t("backupModel1Hint"),
      h("select", {
        className: "dsh-ledger-select dsh-ledger-select-wide",
        value: selected,
          "aria-label": t("compactionModel"),
        onChange: (event) => {
          const [provider, model] = event.target.value ? JSON.parse(event.target.value) : ["", ""];
          patch({ provider, model, reasoningEffort: "" });
        }
      },
        h("option", { value: "" }, t("chooseModel")),
        models.map((model) => h("option", {
          key: JSON.stringify([model.provider, model.id]),
          value: JSON.stringify([model.provider, model.id])
        }, `${model.name} · ${model.provider}`))
      )),
    row("gauge", t("backupModel1Reasoning"), null,
      h("select", {
        className: "dsh-ledger-select",
        value: config?.reasoningEffort ?? "",
          onChange: (event) => patch({ reasoningEffort: event.target.value })
      },
        h("option", { value: "" }, t("modelDefault")),
        efforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name))
      )),

    // --- fallback model ----------------------------------------------------
    // Model 2 exists because a summarizer can fail for reasons the plugin cannot
    // control (rate limit, truncated output, provider outage). Retrying the same
    // model would hit the same wall, so the second attempt needs a different one.
    row("replace", t("backupModel2"),
      config?.fallbackModel
        ? t("fallbackConfigured", { provider: config.fallbackProvider, model: config.fallbackModel })
        : t("fallbackUnconfigured"),
      h("select", {
        className: "dsh-ledger-select dsh-ledger-select-wide",
        value: fallbackSelected,
          "aria-label": t("fallbackCompactionModel"),
        onChange: (event) => {
          const [provider, model] = event.target.value ? JSON.parse(event.target.value) : ["", ""];
          patch({ fallbackProvider: provider, fallbackModel: model, fallbackReasoningEffort: "" });
        }
      },
        h("option", { value: "" }, t("fallbackDisabled")),
        models.map((model) => h("option", {
          key: JSON.stringify([model.provider, model.id]),
          value: JSON.stringify([model.provider, model.id])
        }, `${model.name} · ${model.provider}`))
      )),
    config?.fallbackModel
      ? row("gauge", t("backupModel2Reasoning"), null,
          h("select", {
            className: "dsh-ledger-select",
            value: config?.fallbackReasoningEffort ?? "",
                  onChange: (event) => patch({ fallbackReasoningEffort: event.target.value })
          },
            h("option", { value: "" }, t("modelDefault")),
            fallbackEfforts.map((effort) => h("option", { key: effort.id, value: effort.id }, effort.name))
          ))
      : null,

    // --- supplementary prompt ------------------------------------------------
    // The built-in and rescue paths have separate supplementary prompts. The
    // built-in box puts the editable extra text above the fixed prompt (it is
    // sent before the instruction), the rescue box keeps the fixed prompt above.
    h("div", { className: "dsh-ledger-prompt" },
      h("div", { className: "dsh-ledger-prompt-head" },
        h(SettingIcon, { name: "list", size: 13 }),
        h("span", { className: "dsh-ledger-prompt-title" }, t("extraPromptTitle"))
      ),
      h("p", { className: "dsh-ledger-muted" }, t("extraPromptHint")),
      promptBox(
        "officialPromptTitle", "officialExtraPromptLabel",
        state?.prompts?.official ?? "",
        state?.prompts?.extraLeadBefore ?? "在以下要求基础上，额外要求：\n",
        "officialExtraPrompt", "officialExtraPromptPlaceholder", 4, true
      ),
      promptBox(
        "rescuePromptTitle", "rescueExtraPromptLabel",
        state?.prompts?.rescue ?? "",
        state?.prompts?.extraLead ?? "在以上要求基础上，额外要求：\n",
        "rescueExtraPrompt", "rescueExtraPromptPlaceholder", 5, false
      )
    ),

    // --- live probe --------------------------------------------------------
    // Resolving a model and listing its reasoning levels proves only that the
    // adapter knows about it. Whether it *answers* is a different question: credits,
    // revoked keys, rate limits, a model that rejects its own reasoning parameter,
    // or a summarizer that returns unusable prose all fail at request time. These
    // two buttons spend one real request to find out before a compaction needs it.
    h("div", { className: "dsh-ledger-probe" },
      h("div", { className: "dsh-ledger-probe-head" },
        h(SettingIcon, { name: "pulse", size: 13 }),
        h("span", { className: "dsh-ledger-probe-title" }, t("probeTitle")),
        h("span", { className: "dsh-ledger-probe-note" }, t("probeHint"))
      ),
      h("div", { className: "dsh-ledger-probe-controls" },
        h("label", { className: "dsh-ledger-probe-label" }, t("probeSize")),
        h("select", {
          className: "dsh-ledger-select",
          value: probeSize,
          disabled: probing !== "",
          "aria-label": t("probeSize"),
          onChange: (event) => setProbeSize(event.target.value)
        },
          (sizes.length ? sizes : [{ id: "tiny", label: t("probeTiny") }]).map((size) =>
            h("option", { key: size.id, value: size.id }, size.labels?.[language] ?? size.label))
        )
      ),
      h("div", { className: "dsh-ledger-probe-buttons" },
        probeButton("1", t("probeModel1"), config?.model ? `${config.provider}/${config.model}` : t("probeUnconfigured")),
        probeButton("2", t("probeModel2"), config?.fallbackModel ? `${config.fallbackProvider}/${config.fallbackModel}` : t("probeUnconfigured"))
      ),
      probeResult("1"),
      probeResult("2")
    ),
  );

  const ingressPane = h("div", { className: "dsh-ledger-tabpane" },
    toggle("ingress", t("shaping"),
      t("shapingHint"), "ingress"),
    toggle("image", t("snapImages"),
      t("snapImagesHint"), "snapImages"),
    number("gauge", t("shapingThreshold"), t("shapingThresholdHint"), "minSnapTokens", { min: 200, max: 200000, step: 100, suffix: "tok", fallback: 3000 }),
    number("image", t("imagePixelBudget"),
      t("imagePixelBudgetHint"),
      "imagePixelBudget", { min: 200000, max: 4000000, step: 10000, suffix: "px", fallback: 640000 }),
    number("percent", t("imageSavingsRatio"), t("imageSavingsRatioHint"), "savingsRatio", { min: 5, max: 100, step: 1, suffix: "%", fallback: 85, scale: 100 }),
    // The confirm toggle belongs with the mechanical half: it guards the manual fold
    // button, which is a ledger feature, not a model one. It was on the model tab
    // only because the fold tab used to hold it.
    toggle("shield", t("confirmFold"), t("confirmFoldHint"), "confirmFold"),
  );

  // The fold tab is gone: everything it held described the same two decisions the
  // model tab already makes. The confirm toggle moved next to the engine choice it
  // belongs to, and the command hint moved here.
  const diagPane = h("div", { className: "dsh-ledger-tabpane" },
    h("div", { className: "dsh-ledger-diag-head" },
      h("button", { type: "button", className: "dsh-ledger-btn", disabled: healthBusy, onClick: loadHealth },
        h(SettingIcon, { name: "pulse", size: 13 }), t(healthBusy ? "diagLoading" : "diagRefresh")),
      h("button", {
        type: "button",
        className: "dsh-ledger-btn",
        // Same second-click guard as the fold button: the totals are gone for good
        // once removed, and there is no undo to fall back on.
        "data-armed": resetArmed ? "1" : undefined,
        disabled: resetBusy,
        title: t(resetArmed ? "diagResetArmedTitle" : "diagResetTitle"),
        onClick: resetStats
      },
        h(SettingIcon, { name: "trash", size: 13 }),
        t(resetBusy ? "diagResetting" : resetArmed ? "diagResetArmed" : "diagReset")),
      health ? h("span", { className: "dsh-ledger-ver" }, "v" + health.version) : null
    ),
    healthError ? h("div", { className: "dsh-ledger-note", "data-error": true }, renderCompactCopy(t, healthError)) : null,
    health ? h(DiagGroups, { health }) : h("p", { className: "dsh-ledger-muted" }, t("diagRefreshHint")),
    health && health.ingress.lastError
      ? h("div", { className: "dsh-ledger-note", "data-error": true }, t("diagLastError", { detail: health.ingress.lastError }))
      : null,
    // The fold-card sample used to sit here, left over from the fold tab that was
    // removed. It was reference material rather than a reading, so it went with
    // that tab: what remains on this tab is the live counters and the commands.
    h("p", { className: "dsh-ledger-muted" },
      t("diagCommands"))
  );


  // ---------------------------------------------------------------------------
  // 自动压缩 tab: which engine runs it, and the numbers that decide when.
  // ---------------------------------------------------------------------------
  const triggerPane = h(TriggerPane, { config, patch, saving, preview, previewBusy, loadPreview, toggle, number, row });

  const panes = { model: modelPane, trigger: triggerPane, ingress: ingressPane, diag: diagPane };

  return h("div", { className: "dsh-ledger-root", lang: language },
    h("div", { className: "dsh-ledger-title" },
      h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
      h("h2", null, t("title")),
      health ? h("span", { className: "dsh-ledger-ver" }, "v" + health.version) : null
    ),
    h("p", { className: "dsh-ledger-muted" }, t("settingsDescription")),
    h(TabBar, { tabs: [
      { id: "trigger", label: t("tabTrigger"), icon: "gauge" },
      { id: "model", label: t("tabModel"), icon: "model" },
      { id: "ingress", label: t("tabMechanical"), icon: "ingress" },
      { id: "diag", label: t("tabDiagnostics"), icon: "pulse", badge: health && health.ingress.ok === false ? "!" : undefined }
    ], active: tab, onSelect: setTab }),
    panes[tab],
    message
      ? h("div", {
          className: "dsh-ledger-note",
          // A rejected write must not look like the "已自动保存" acknowledgement.
          "data-error": messageFailed ? true : undefined,
          role: "status"
        }, renderCompactCopy(t, message))
      : null
  );
}

function TabBar({ tabs, active, onSelect }) {
  return h("div", { className: "dsh-ledger-tabs", role: "tablist" },
    tabs.map((tab) => h("button", {
      key: tab.id,
      type: "button",
      role: "tab",
      className: "dsh-ledger-tab",
      "data-active": tab.id === active ? "1" : undefined,
      "aria-selected": tab.id === active,
      onClick: () => onSelect(tab.id)
    },
      h(SettingIcon, { name: tab.icon, size: 14 }),
      h("span", null, tab.label),
      tab.badge ? h("span", { className: "dsh-ledger-tab-badge" }, tab.badge) : null
    ))
  );
}

/** Number field that keeps its own text while typing and commits on blur. */
function NumberField({ icon, label, hint, value, disabled, options, onCommit }) {
  const [text, setText] = React.useState(String(value));
  React.useEffect(() => { setText(String(value)); }, [value]);
  const commit = () => {
    const parsed = Number(text);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    onCommit(parsed);
  };
  return h("div", { className: "dsh-ledger-row" },
    h("div", { className: "dsh-ledger-row-head" },
      h("span", { className: "dsh-ledger-row-icon", "aria-hidden": "true" }, h(SettingIcon, { name: icon })),
      h("label", { className: "dsh-ledger-row-label" }, label),
      h("span", { className: "dsh-ledger-num" },
        h("input", {
          type: "number",
          className: "dsh-ledger-input",
          value: text,
          disabled,
          min: options.min,
          max: options.max,
          step: options.step,
          inputMode: "numeric",
          onChange: (event) => setText(event.target.value),
          onBlur: commit,
          onKeyDown: (event) => { if (event.key === "Enter") event.currentTarget.blur(); }
        }),
        options.suffix ? h("span", { className: "dsh-ledger-suffix" }, options.suffix) : null
      )
    ),
    hint ? h("p", { className: "dsh-ledger-hint" }, hint) : null
  );
}

/**
 * The two-strategy choice, as one control.
 *
 * `replaceDefault` and `engine` were separate rows that both answered "fold or
 * model?" — and `chooseFor` reads `replaceDefault` first, so with it on the engine
 * buttons were clickable but unread. One control now writes both fields together,
 * so the stored config cannot say two different things:
 *
 *   机械 → replaceDefault: true   engine: "auto"
 *   模型 → replaceDefault: false  engine: "saviour"
 *
 * `auto` stays reachable through the command line (`/compact-manager auto`) and as
 * the stored default for configs that never touched this row; it is not offered
 * as a button, because "auto" is a rule about the *other* settings, not a third
 * strategy. Neither branch depends on `ENGINES` order.
 */
const ENGINE_CHOICES = [
  ["ledger", "tabMechanical"],
  ["saviour", "tabModel"]
];

/** Which of the two buttons a config selects. */
function engineChoice(config) {
  return config?.replaceDefault === true || config?.engine === "ledger" ? "ledger" : "saviour";
}

/** The patch for one choice; both fields move together. */
function enginePatch(choice) {
  return choice === "ledger"
    ? { replaceDefault: true, engine: "auto" }
    : { replaceDefault: false, engine: "saviour" };
}

function EngineChoice({ config, onPick, t }) {
  const active = engineChoice(config);
  return h("span", { className: "dsh-ledger-seg", role: "group", "aria-label": t("engine") },
    ENGINE_CHOICES.map(([value, key]) => h("button", {
      key: value,
      type: "button",
      className: "dsh-ledger-seg-btn",
      "data-active": active === value ? "1" : undefined,
      "aria-pressed": active === value,
      disabled: active === value,
      onClick: () => onPick(enginePatch(value))
    }, t(key)))
  );
}

/** The row this control renders. It is the only place that decides who does the
 *  automatic compaction; `压缩方式` below only refines the model branch. */
function engineRow(row, config, patch, t) {
  return row("replace", t("engine"),
    t("engineHint"),
    h(EngineChoice, { config, onPick: patch, t }));
}

/**
 * The automatic-compaction trigger, with the resolved number on screen.
 *
 * Three settings decide when a compaction starts, and none of them is meaningful
 * alone — `0.9` means 90% on a million-token window and 75% on a 131K one, because
 * `headroomTokens` is absolute. So this pane does not just collect three numbers:
 * it shows the token count where compaction will actually fire, says which of the
 * two limits decided it, and explains what each field does in that context.
 *
 * The resolved value comes from the Host (`?threshold=1`) rather than from a local
 * copy of the formula, so what the page promises is what the engine enforces.
 */
function TriggerPane({ config, patch, saving, preview, previewBusy, loadPreview, toggle, number, row }) {
  const t = useCompactLocale().t;
  const error = renderCompactCopy(t, preview?.errorCopy) || preview?.error;
  const spec = preview?.spec;
  const known = spec?.known === true;
  const cappedByHeadroom = spec?.cappedBy === "headroom";
  const windowTokens = spec?.contextWindow || 0;
  const percent = known ? spec.thresholdPercent : 0;

  // The bar fills to the trigger, and the retained tail is drawn on top of it: the
  // relationship that matters is retain < threshold, and it is invisible as two
  // separate percentages.
  const retainShare = known && percent > 0 ? Math.min(100, (spec.retainTokens / Math.max(1, spec.thresholdTokens)) * 100) : 0;

  return h("div", { className: "dsh-ledger-tabpane" },
    h("p", { className: "dsh-ledger-muted" },
      t("triggerIntro")),

    // The engine choice leads this tab: it decides whether the threshold numbers
    // below are even consulted (the mechanical fold schedules itself), so putting it
    // after them would state the numbers first and their precondition second.
    engineRow(row, config, patch, t),

    toggle("pulse", t("triggerOverride"),
      t("triggerOverrideHint"),
      "thresholdOverride"),

    number("gauge", t("triggerRatio"),
      t("triggerRatioHint"),
      "thresholdRatio", { min: 10, max: 95, step: 1, suffix: "%", fallback: 90, scale: 100 }),

    number("percent", t("triggerHeadroom"),
      t("triggerHeadroomHint"),
      "headroomTokens", { min: 0, max: 400000, step: 1024, suffix: "tok", fallback: 32768 }),

    number("list", t("triggerRetain"),
      t("triggerRetainHint"),
      "retainRatio", { min: 2, max: 50, step: 1, suffix: "%", fallback: 16, scale: 100 }),

    h("div", { className: "dsh-ledger-result" },
      h("div", { className: "dsh-ledger-result-head" },
        h("span", { className: "dsh-ledger-result-title" },
          h(SettingIcon, { name: "pulse", size: 13 }), t("triggerPreview")),
        previewBusy ? h("span", { className: "dsh-ledger-ver" }, t("triggerCalculating")) : null
      ),

      error
        ? h("div", { className: "dsh-ledger-note", "data-error": true }, error)
        : null,

      !config?.thresholdOverride && !error
        ? h("p", { className: "dsh-ledger-muted" },
            t("triggerOverrideOff"))
        : null,

      known
        ? h("div", null,
            h("div", { className: "dsh-ledger-big" },
              h("span", { className: "dsh-ledger-big-num" }, formatTokens(spec.thresholdTokens)),
              h("span", { className: "dsh-ledger-big-unit" }, "tok"),
              h("span", { className: "dsh-ledger-big-pct" }, percent.toFixed(1) + "%")
            ),
            h("p", { className: "dsh-ledger-hint" },
              t("triggerBudget", {
                window: formatTokens(windowTokens),
                reserved: formatTokens(spec.reservedTokens),
                budget: formatTokens(spec.messageBudget)
              })),

            h("div", { className: "dsh-ledger-bar", title: t("triggerBarTitle", { tokens: spec.thresholdTokens }) },
              h("div", { className: "dsh-ledger-bar-fill", style: { width: Math.min(100, percent) + "%" } },
                h("div", { className: "dsh-ledger-bar-retain", style: { width: retainShare + "%" } })
              )
            ),
            h("div", { className: "dsh-ledger-bar-legend" },
              h("span", null, h("i", { className: "dsh-ledger-swatch", "data-kind": "retain" }),
                t("triggerRetainedTokens", { tokens: formatTokens(spec.retainTokens) })),
              h("span", null, h("i", { className: "dsh-ledger-swatch", "data-kind": "foldable" }),
                t("triggerFoldableTokens", { tokens: formatTokens(Math.max(0, spec.thresholdTokens - spec.retainTokens)) }))
            ),

            h("div", { className: "dsh-ledger-calc" },
              h("div", { className: "dsh-ledger-calc-row", "data-win": cappedByHeadroom ? undefined : "1" },
                h("code", null, t("triggerRatioFormula", { percent: (spec.thresholdRatio * 100).toFixed(0) })),
                h("span", null, "= " + formatTokens(spec.byRatio) + " tok"),
                cappedByHeadroom ? null : h("em", null, t("triggerApplied"))
              ),
              h("div", { className: "dsh-ledger-calc-row", "data-win": cappedByHeadroom ? "1" : undefined },
                h("code", null, t("triggerHeadroomFormula")),
                h("span", null, "= " + formatTokens(spec.byHeadroom) + " tok"),
                cappedByHeadroom ? h("em", null, t("triggerApplied")) : null
              ),
              h("div", { className: "dsh-ledger-calc-note" },
                cappedByHeadroom
                  ? t("triggerHeadroomWins", { percent: percent.toFixed(1) })
                  : t("triggerRatioWins", { percent: (spec.thresholdRatio * 100).toFixed(0) }))
            ),

            spec.retainClamped
              ? h("div", { className: "dsh-ledger-note", "data-error": true },
                  t("triggerRetainClamped", { percent: (spec.retainRatio * 100).toFixed(0), tokens: formatTokens(spec.retainTokens) }))
              : null
          )
        : h("p", { className: "dsh-ledger-muted", "data-error": error ? undefined : true },
            error ? "" : spec?.reason === "no-window"
              ? t("triggerNoWindow")
              : spec?.reason === "headroom-over-budget"
                ? t("triggerHeadroomOverBudget", { headroom: formatTokens(spec.headroomTokens), budget: formatTokens(spec.messageBudget) })
                : spec?.reason === "reserved-over-window"
                  ? t("triggerReservedOverWindow", { reserved: formatTokens(spec.reservedTokens), window: formatTokens(spec.contextWindow) })
                  : t("triggerLoading")),

      preview?.model
        ? h("p", { className: "dsh-ledger-muted" }, t("triggerCurrentModel", { provider: preview.model.provider, model: preview.model.model }))
        : null
    ),

    h("p", { className: "dsh-ledger-muted" }, t("triggerCommand")),
  );
}


/**
 * Diagnostics, split the way the plugin actually works: the model path and the
 * non-model path.
 *
 * Every earlier attempt grouped by subsystem (ingress vs compaction) and ended up
 * mixing the two strategies inside one group, which left the pane unable to answer
 * the only question that matters — "did the model ever run, and how much did each
 * strategy save?". The two groups below are disjoint: nothing under 非模型压缩
 * spends tokens, nothing under 模型压缩 avoids spending them.
 *
 * Every cell carries a `title`. These numbers are cumulative and shared by every
 * session in the process, so a bare "0" that is really "no need yet" is
 * indistinguishable from "broken" without a hint.
 */
function DiagGroups({ health }) {
  const { t, language } = useCompactLocale();
  const shaping = health.shaping ?? health.ingress ?? {};
  const model = health.compaction?.model ?? {};
  const mechanical = health.compaction?.mechanical ?? {};
  const lastRun = model.lastBefore || model.lastAfter
    ? `${formatTokens(model.lastBefore)} → ${formatTokens(model.lastAfter)} tok`
    : t("diagNeverRun");

  // The model that answered the most recent run, plus when. Rendered as a full-width
  // row rather than a cell because a provider/model pair plus a timestamp does not fit
  // in a half-width column without truncation — and a truncated model name is exactly
  // the thing this row exists to show.
  const last = model.last ?? {};
  const lastModelLabel = last.provider && last.model
    ? `${last.provider}/${last.model}` + (last.reasoningEffort ? ` · ${last.reasoningEffort}` : "")
    : t("diagNeverRun");
  const lastModelNote = last.at
    ? new Date(last.at).toLocaleString(language)
    : "";

  // The fold has no model to name, so its "最近一次" row shows the span and the
  // time. `lastFoldAt` is zero until the first fold of the process, which is a
  // different state from "folded, but the numbers were lost".
  const lastFold = mechanical.lastBefore || mechanical.lastAfter
    ? `${formatTokens(mechanical.lastBefore)} → ${formatTokens(mechanical.lastAfter)} tok`
    : t("diagNeverRun");
  const lastFoldNote = mechanical.lastAt ? new Date(mechanical.lastAt).toLocaleString(language) : "";

  // The group holds two different ways of saving tokens locally — folding old
  // history into a short card, and reshaping oversized tool results — and 共省 is
  // read as the group's total. Summing them here is the honest number: reporting
  // only the shaping half made a fold that saved 67k sit beside "共省 0 tok".
  const mechanicalSaved = (Number(mechanical.savedTokens) || 0) + (Number(shaping.savedTokens) || 0);

  return h("div", { className: "dsh-ledger-diag-groups" },
    h("div", { className: "dsh-ledger-diag-group", "data-kind": "model" },
      h(DiagGroupHead, { title: t("diagModelTitle"), note: t("diagModelNote") }),
      h("div", { className: "dsh-ledger-grid" },
        // The total ("压缩次数") was removed on request: it was the sum of the two
        // cells below, so it repeated information the split already carried.
        h(DiagCell, {
          label: t("diagAutoModel"),
          value: String(model.autoRuns ?? 0),
          title: t("diagAutoModelTitle")
        }),
        h(DiagCell, {
          label: t("diagManualModel"),
          value: String(model.manualRuns ?? 0),
          title: t("diagManualModelTitle")
        }),
        h(DiagCell, {
          label: t("diagFailures"),
          value: String(model.failures ?? 0),
          bad: (model.failures ?? 0) > 0,
          title: t("diagModelFailuresTitle")
        }),
        h(DiagCell, {
          label: t("diagSaved"),
          value: formatTokens(model.savedTokens) + " tok",
          title: t("diagModelSavedTitle")
        }),
        h(DiagCell, {
          label: t("diagLastRun"),
          value: lastRun,
          title: t("diagLastRunTitle")
        })
      ),
      // Full-width: the model identity is the answer to "which one actually ran",
      // and a fallback needs to name both models, which does not fit half a row.
      h("div", { className: "dsh-ledger-last-model", "data-fellback": last.fellBack ? "1" : undefined },
        h("span", { className: "dsh-ledger-last-model-key" }, t("diagLastModel")),
        h("span", { className: "dsh-ledger-last-model-val", title: lastModelLabel }, lastModelLabel),
        lastModelNote ? h("span", { className: "dsh-ledger-last-model-at" }, lastModelNote) : null,
        last.fellBack && last.failedModel
          ? h("span", { className: "dsh-ledger-last-model-note" },
              t("diagModelFallback", { provider: last.failedProvider, model: last.failedModel }))
          : null
      )
    ),
    h("div", { className: "dsh-ledger-diag-group", "data-kind": "mechanical" },
      h(DiagGroupHead, { title: t("diagMechanicalTitle"), note: t("diagMechanicalNote") }),
      h("div", { className: "dsh-ledger-grid" },
        // Cell order mirrors the model group on purpose: the two trigger counts
        // first, then 失败, then 共省, then 最近一次. Reading the two groups side by
        // side should compare the same positions, not two different layouts.
        h(DiagCell, {
          label: t("diagManualFold"),
          value: String(mechanical.manual ?? 0),
          title: t("diagManualFoldTitle")
        }),
        h(DiagCell, {
          label: t("diagAutoFold"),
          value: String(mechanical.replaced ?? 0),
          title: t("diagAutoFoldTitle")
        }),
        h(DiagCell, {
          label: t("diagFailures"),
          value: String(shaping.failures ?? 0),
          bad: (shaping.failures ?? 0) > 0,
          title: t("diagShapingFailuresTitle")
        }),
        h(DiagCell, {
          label: t("diagSaved"),
          value: formatTokens(mechanicalSaved) + " tok",
          title: t("diagMechanicalSavedTitle")
        }),
        h(DiagCell, {
          label: t("diagLastFold"),
          value: lastFold,
          title: t("diagLastFoldTitle")
        }),
        // 已定形 / 状态 / 会话 API / 钩住引擎 were removed on request: they were
        // implementation health, not a reading of what the plugin saved. 贴图改写
        // stays as the one reshaping detail the saved-token total cannot convey.
        h(DiagCell, {
          label: t("diagImageRewrites"),
          value: String(shaping.snapped ?? 0),
          title: t("diagImageRewritesTitle")
        })
      ),
      // Full-width row, mirroring 上次用的模型 in the model group: the fold has no
      // model to name, so this row carries the timestamp that group shows on the
      // right of its own last-run row.
      h("div", { className: "dsh-ledger-last-model" },
        h("span", { className: "dsh-ledger-last-model-key" }, t("diagLastFoldTime")),
        h("span", { className: "dsh-ledger-last-model-val", title: lastFoldNote || t("diagNeverRun") }, lastFoldNote || t("diagNeverRun"))
      )
    )
  );
}


function DiagGroupHead({ title, note }) {
  return h("div", { className: "dsh-ledger-diag-group-head" },
    h("span", { className: "dsh-ledger-diag-group-title" }, title),
    note ? h("span", { className: "dsh-ledger-diag-group-note", title: note }, note) : null
  );
}

function DiagCell({ label, value, bad, title }) {
  return h("div", { className: "dsh-ledger-cell", "data-bad": bad ? "1" : undefined, title: title || undefined },
    h("span", { className: "dsh-ledger-cell-key" }, label),
    h("span", { className: "dsh-ledger-cell-val", title: title || String(value) }, value)
  );
}

function formatTokens(value) {
  const number = Number(value) || 0;
  if (number >= 1000) return (number / 1000).toFixed(number >= 10000 ? 0 : 1) + "k";
  return String(Math.round(number));
}

/**
 * Elapsed time, in the unit that reads best.
 *
 * Sub-second results are the common case for a small probe, and "0.4s" is far more
 * informative there than "400ms" is at ten seconds — so the unit follows the
 * magnitude rather than being fixed.
 */
function formatMs(value, t) {
  const ms = Math.max(0, Number(value) || 0);
  if (ms < 1000) return Math.round(ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(ms < 10000 ? 2 : 1) + " s";
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.round((ms % 60000) / 1000);
  return t("elapsedMinutes", { minutes, seconds });
}


const ICON_PATHS = {
  ingress: ["M12 3v9", "m8 8 4 4 4-4", "M5 16v2a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-2"],
  image: ["M4 5h16v14H4z", "m5 16 4-5 3 4 2-2 4 3"],
  gauge: ["M5 17a8 8 0 1 1 14 0", "m12 17 4-5"],
  percent: ["M7 7h.01M17 17h.01", "M17 7 7 17"],
  replace: ["M4 8h12l-3-3", "M20 16H8l3 3"],
  shield: ["M12 4l7 3v5c0 4-3 6.5-7 8-4-1.5-7-4-7-8V7z", "m9 12 2 2 4-4"],
  pulse: ["M3 12h4l2-5 3 10 2-5h7"],
  trash: ["M5 7h14", "M10 4h4", "M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12", "M10 11v6", "M14 11v6"],
  list: ["M4 7h16M4 12h16M4 17h10"],
  model: ["M12 3l7 4v10l-7 4-7-4V7z", "M12 12l7-4", "M12 12v9", "M12 12 5 8"],
  bolt: ["M13 2 4 14h7l-1 8 10-12h-7l1-8z"]
};

function SettingIcon({ name, size }) {
  const paths = ICON_PATHS[name] ?? ICON_PATHS.pulse;
  return h("svg", {
    viewBox: "0 0 24 24",
    width: size || 15,
    height: size || 15,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": "true"
  }, paths.map((d, index) => h("path", { key: index, d })));
}

/**
 * Error boundary for the settings page.
 *
 * Without one, a render-time throw unmounts the whole settings dialog — the user
 * sees a blank page and no explanation. Catching it here keeps the rest of the
 * dialog alive and prints the message, which is also the only way to read such a
 * failure back from a shipped desktop build.
 */
class SectionBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error, info) {
    console.error("[dsh-compact-manager] settings page crashed:", error, info);
  }
  render() {
    const { t, language } = this.props;
    const error = this.state.error;
    if (error) {
      return h("div", { className: "dsh-ledger-root", lang: language },
        h("div", { className: "dsh-ledger-title" },
          h("span", { className: "dsh-ledger-title-icon", "aria-hidden": "true" }, h(FoldBoltIcon)),
          h("h2", null, t("title"))),
        h("p", { className: "dsh-ledger-muted" }, t("boundaryError")),
        h("div", { className: "dsh-ledger-note", "data-error": true }, String(error?.message ?? error)),
        h("div", { className: "dsh-ledger-note" }, String(error?.stack ?? "")),
        h("button", { type: "button", className: "dsh-ledger-btn", onClick: () => this.setState({ error: null }) }, t("retry"))
      );
    }
    return this.props.children ?? null;
  }
}

// ---------------------------------------------------------------------------
// Settings nav glyph
// ---------------------------------------------------------------------------

/**
 * Why this exists: the settings nav paints its glyph from a fixed table keyed by
 * section id — `navIcon()` in `@deepseek-ai/dsh-client-ui-settings-general` knows
 * account / models / agent-presets / plugins / archived-sessions, and every other
 * id falls back to the settings gear. A slot registration cannot supply its own:
 * the entry carries an `icon` field, but `navIcon(row.id)` never reads it, so
 * passing one changes nothing.
 *
 * So the row is decorated after the fact, the technique dsh-skills-manager uses
 * for the same problem: match the nav button whose label is ours, mark it, and
 * let one owned stylesheet hide the host `svg` and paint the official compact
 * mark as a masked `::before`. Matching on the label (not on position) means the
 * decoration survives reordering and does not touch the other rows. Every marker
 * and the stylesheet are removed again when this fiber unloads, so disabling the
 * plugin restores the host gear exactly.
 */

/**
 * Whether a plugin-detail slot subject names this plugin.
 *
 * The slot is rendered on all three tiers of the plugin manager, and each hands
 * over a different subject shape:
 *
 * - `{ kind: "bundle", pkg }`  — a package's own page, the tier the desktop app
 *   opens for an installed plugin; identified by `pkg.name`.
 * - `{ kind: "row", pkg, row }` — one component row inside a package page, or a
 *   profile entry; identified by `row.moduleName`.
 * - `{ kind: "item", id }`      — an official plugin's card; identified by `id`.
 *
 * Anything else (an unknown shape, a Host that renames the fields) renders
 * nothing rather than throwing: a throw here unmounts the whole detail page.
 */
function ownsSubject(subject) {
  if (!subject || typeof subject !== "object") return false;
  if (subject.kind === "bundle") return subject.pkg?.name === PACKAGE;
  if (subject.kind === "row") return subject.row?.moduleName === PACKAGE;
  if (subject.kind === "item") return subject.id === PACKAGE;
  return false;
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const inject = ["slots"];
const name = PACKAGE + "-client";

function SettingsSection() {
  const { t, language } = useCompactLocale();
  return h(SectionBoundary, { t, language }, h(SettingsPanel));
}

function apply(ctx) {
  // Older or reduced client compositions can still use the plugin dictionaries.
  ctx.inject(["locale"], (child) => {
    child.effect(() => followHarnessLocale(child.locale), PACKAGE + ": dictionaries");
  });

  // One owned <style> element, keyed by plugin so a reload replaces it instead of
  // stacking a second copy, and removed when this fiber unloads.
  ctx.effect(() => {
    const id = PACKAGE + "/style.css";
    let tag = document.querySelector("style[data-plugin-css=" + JSON.stringify(id) + "]");
    if (tag === null) {
      tag = document.createElement("style");
      tag.dataset.plugin = PACKAGE;
      tag.dataset.pluginCss = id;
      document.head.appendChild(tag);
    }
    tag.textContent = CSS;
    return () => { tag.remove(); };
  }, PACKAGE + ": css");

  ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
    name: "conversation.input.right",
    id: "compact-manager-popup-anchor",
    order: 100,
    inject: (sessionId) => ({ sessionId })
  }, PopupBridge));

  // The settings pane owns the form. `label` is what the settings nav shows, and
  // `SectionBoundary` keeps a render-time throw from unmounting the whole dialog.
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "compact-manager",
    order: 18,
    // The navigation sits in the Harness shell, outside the plugin pane.
    label: () => ownTranslations[automaticLocale()]("title")
  }, SettingsSection));

  // The icon beside that nav row. The shell renders
  // `renderSlot("settings.section.icon", { size: 16, active }, { only: row.id,
  // fallback: navIcon(row.id) })`, so an unregistered id falls back to the generic
  // gear. Registering here is what turns that gear into the compaction mark —
  // this used to be done by hiding the fallback with CSS and painting a pseudo
  // element, which left the gear visible because it sits in a wrapper span.
  // `{ only: id }` scopes it: the slot is rendered once per settings row.
  ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
    name: "settings.section.icon",
    id: "compact-manager",
    order: 18
  }, (props) => h(FoldBoltIcon, { size: props?.size ?? 16 })));

  // The plugin detail page alternative, disabled: the same form used to render
  // inside the plugin's own detail page. Kept as a comment rather than deleted so
  // moving it back is one uncomment. `ownsSubject` below is kept for the same
  // reason — it is only needed by this registration.
  //
  // ctx.slots.inject("plugins.detail.section", () => ctx.slots.register({
  //   name: "plugins.detail.section",
  //   id: "compact-manager",
  //   order: 18
  // }, (props) => (ownsSubject(props?.subject) ? h(SettingsSection) : null)));
}

exports.PopupBridge = PopupBridge;
exports.CompactFooter = CompactFooter;
exports.SettingsPanel = SettingsPanel;
exports.DiagGroups = DiagGroups;
exports.DiagCell = DiagCell;
exports.TriggerPane = TriggerPane;
exports.FoldBoltIcon = FoldBoltIcon;
exports.apply = apply;
exports.inject = inject;
exports.name = name;
