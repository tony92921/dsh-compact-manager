/** Optional Cordis lookup. Never use ctx.llm / ctx.tokenMeter without inject. */
export function getService(ctx, name) {
  if (!ctx || typeof ctx.get !== "function") return undefined;
  return ctx.get(name);
}

/**
 * Read one session event by sequence number across DSH versions.
 *
 * DSH 0.1.5 removed the public `session.events` accessor in favour of
 * `session.eventAt(seq)`; earlier releases only exposed the event array.
 * Both shapes are read here so one plugin build spans the rename.
 */
export function sessionEvent(session, seq) {
  if (!session) return undefined;
  if (typeof session.eventAt === "function") return session.eventAt(seq);
  const events = session.events;
  if (Array.isArray(events)) return events[seq];
  return events?.[seq];
}

/** Whether this session exposes the 0.1.5+ event accessor. */
export function hasEventAccessor(session) {
  return typeof session?.eventAt === "function";
}

/**
 * Read one session projection across DSH versions.
 *
 * DSH 0.4 exposes the view value through `getProjections(session, keys).values`;
 * the registry-level `stateOf` is deprecated and logs on first use. Earlier
 * releases only provide `stateOf`, so keep it as the fallback.
 */
export function readSessionProjection(ctx, session, key) {
  const projections = ctx?.sessionProjections;
  if (!projections) return undefined;
  if (typeof projections.getProjections === "function") {
    return projections.getProjections(session, [key])?.values?.[key];
  }
  return typeof projections.stateOf === "function" ? projections.stateOf(session, key) : undefined;
}
