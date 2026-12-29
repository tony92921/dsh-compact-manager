/** Plugin-owned Host copy; provider messages and model prompts are intentionally not translated. */
const messages = {
  officialPromptSyncFailed: [
    "could not read the installed DSH compaction prompt; showing the bundled snapshot",
    "未能从已安装的 DSH 读取官方压缩提示词，改用内置快照"
  ],
  commandUsage: [
    "Usage: /compact-manager ledger|saviour|auto (mechanical is an alias for ledger), or /compact-manager status",
    "用法：/compact-manager ledger|saviour|auto（mechanical 是 ledger 的别名），或 /compact-manager status"
  ],
  commandDescription: [
    "Choose an engine for this compaction: /compact-manager [ledger|saviour|auto], or /compact-manager status. Compaction replaces history; use the composer buttons to confirm first.",
    "选择本次压缩引擎：/compact-manager [ledger|saviour|auto]，或 /compact-manager status。此操作会替换历史，建议先用输入栏按钮确认。"
  ],
  manualBusy: ["Compaction is unavailable while another compaction is running or the agent is busy.", "压缩暂不可用：已有压缩在跑，或 agent 不在空闲状态。"],
  manualChanged: ["The selected history changed before it could be replaced. The conversation was not changed.", "准备压缩的历史在替换前变了，对话未改动。"],
  manualSummary: ["Compaction could not produce a smaller summary. The conversation was not changed.", "没有生成比原文更短的摘要，对话未改动。"],
  manualCommit: ["Compaction did not finish cleanly. Check this session before retrying.", "压缩没有干净地收尾，重试前先检查当前会话。"],
  manualPersistence: ["Compaction finished, but the session could not be saved.", "压缩完成了，但会话没能保存。"],
  manualFailure: [({ detail }) => `Compaction failed: ${detail}`, ({ detail }) => `压缩失败：${detail}`],
  queuedFold: ["Queued. The mechanical fold will start when the current step ends.", "已排队：当前步骤结束后开始机械折页。"],
  queuedModel: ["Queued. Compaction will start when the current step ends.", "已排队：当前步骤结束后开始压缩。"],
  noFold: ["No history to fold yet.", "暂无可折页的历史。"],
  noHistory: ["No history to compact yet.", "暂无可压缩的历史。"],
  modelNotice: [
    ({ items, tokens, engine }) => `Compacted ${items} history ${items === 1 ? "entry" : "entries"} (about ${tokens} tokens) · Engine: ${engine}`,
    ({ items, tokens, engine }) => `已压缩 ${items} 条历史（约 ${tokens} tokens）· 引擎：${engine}`
  ],
  statusConfig: [
    ({ engine, mode, model, fallback, rescue, ingress, replace, snap, confirm }) =>
      `compact-manager: engine=${engine} mode=${mode} model=${model} fallback=${fallback} rescue=${rescue} ingress=${ingress} replace=${replace} snap=${snap} confirm=${confirm}`,
    ({ engine, mode, model, fallback, rescue, ingress, replace, snap, confirm }) =>
      `compact-manager：引擎=${engine} 模式=${mode} 模型=${model} 备用模型=${fallback} 救援阈值=${rescue} 入境定形=${ingress} 接管压缩=${replace} 图片快照=${snap} 折页确认=${confirm}`
  ],
  statusContext: [
    ({ phase, message, available }) => `  context: ${phase}${message ? ` · ${message}` : ""} · available=${available}`,
    ({ phase, message, available }) => `  上下文：${phase}${message ? ` · ${message}` : ""} · 后端可用=${available}`
  ],
  statusContextError: [({ detail }) => `  context: ${detail}`, ({ detail }) => `  上下文：${detail}`],
  statusEngines: [({ count }) => `  engines hooked: ${count} live`, ({ count }) => `  已接管引擎：${count} 个`],
  statusRuns: [
    ({ model, failures, saved, manual, replaced }) => `  runs: model=${model} (fail ${failures}, saved≈${saved} tok) · manual fold=${manual} · replaced fold=${replaced}`,
    ({ model, failures, saved, manual, replaced }) => `  次数：模型压缩=${model}（失败 ${failures}，约省 ${saved} tokens）· 手动折页=${manual} · 接管折页=${replaced}`
  ],
  statusTrigger: [
    ({ override, ratio, headroom, retain }) => `  trigger: ${override ? "override" : "official"} ratio=${ratio}% headroom=${headroom} retain=${retain}%`,
    ({ override, ratio, headroom, retain }) => `  触发线：${override ? "自定义" : "官方"} 比例=${ratio}% 预留空间=${headroom} 原文保留=${retain}%`
  ],
  statusIngressFailed: [({ failures, detail }) => `  ingress FAILING (${failures}): ${detail}`, ({ failures, detail }) => `  入境定形失败（${failures} 次）：${detail}`],
  statusIngressIdle: ["  ingress idle: no sufficiently large tool results yet", "  入境定形空闲：还没有足够大的工具结果。"],
  statusIngressOk: [
    ({ shaped, snapped, savedTokens }) => `  ingress ok: shaped ${shaped}${snapped ? ` snapped ${snapped}` : ""}${savedTokens ? ` saved≈${savedTokens} tok` : ""}`,
    ({ shaped, snapped, savedTokens }) => `  入境定形正常：已定形 ${shaped} 项${snapped ? ` · 图片快照 ${snapped} 项` : ""}${savedTokens ? ` · 约省 ${savedTokens} tokens` : ""}`
  ],
  statusIdle: ["idle", "空闲"],
  statusQueued: ["queued", "已排队"],
  statusRunning: ["running", "进行中"],
  statusDone: ["done", "已完成"],
  statusFailed: ["failed", "失败"],
  on: ["on", "开启"],
  off: ["off", "关闭"],
  none: ["none", "无"],
  notApplicable: ["n/a", "不适用"],
  yes: ["true", "是"],
  no: ["false", "否"],
  unknownError: ["Unknown error", "未知错误"],
  statsWriteFailed: [({ detail }) => `stats write failed: ${detail}`, ({ detail }) => `统计写入失败：${detail}`],
  statsReadFailed: [({ detail }) => `stats read failed: ${detail}`, ({ detail }) => `统计读取失败：${detail}`],
  statsRemoveFailed: [({ detail }) => `stats remove failed: ${detail}`, ({ detail }) => `统计清除失败：${detail}`],
  statsLoaded: [({ path }) => `stats loaded from ${path}`, ({ path }) => `已从 ${path} 读取统计`],
  ingressFailed: [({ detail }) => `ingress shaping failed: ${detail}`, ({ detail }) => `入境定形失败：${detail}`],
  ingressAppendFailed: ["Ingress shaping could not append to the session log.", "入境定形未能写入会话日志。"],

  forbidden: ["Forbidden", "禁止访问"],
  methodNotAllowed: ["Method not allowed", "不支持此请求方法"],
  jsonRequired: ["JSON required", "请求需要 JSON"],
  requestTooLarge: ["Request too large", "请求过大"],
  invalidRequest: ["Invalid request", "请求无效"],
  invalidJson: ["Invalid JSON", "JSON 无效"],
  invalidAction: ["Invalid action", "操作无效"],
  invalidLocale: ["Language must be auto, en, or zh.", "语言设置必须是 auto、en 或 zh。"],
  invalidSettings: ["Invalid compaction settings", "压缩设置无效"],
  probeModelNumber: ["model must be 1 or 2", "model 必须为 1 或 2"],
  completeModel: ["Select both a provider and a compaction model.", "请选择完整的压缩模型。"],
  completeFallback: ["Select both a fallback provider and model, or leave both blank.", "请选择完整的备用模型，或两个都留空。"],
  unsupportedEffort: ["The compaction model does not support this reasoning level.", "不支持这个推理级别。"],
  unsupportedFallbackEffort: ["The fallback model does not support this reasoning level.", "备用模型不支持这个推理级别。"],

  unloaded: ["The plugin was unloaded.", "插件已卸载。"],
  openSession: ["Open the target session first.", "请先打开目标会话。"],
  cancelled: ["Compaction cancelled.", "压缩已取消。"],
  userCancelled: ["The user cancelled compaction.", "用户取消压缩。"],
  blocked: ["Compaction recovery is waiting for you to retry or cancel.", "压缩救援等待用户选择重试或取消。"],
  engineNotReady: ["The compaction engine is not ready.", "压缩引擎未就绪。"],
  officialBinding: [
    ({ count }) => `The official Compact backend is not ready for this session (${count} ${count === 1 ? "match" : "matches"}).`,
    ({ count }) => `当前会话的官方 Compact 后端未就绪（匹配 ${count} 个）。`
  ],
  chooseModel: ["Choose a compaction model in Settings → Compaction first.", "请先在设置 → 压缩管理 中选择压缩模型。"],
  fallbackDone: [({ model }) => `Model 1 failed. The fallback model ${model} completed compaction.`, ({ model }) => `模型 1 失败，已用备用模型 ${model} 完成压缩。`],
  fallbackRetry: [
    ({ model, next }) => `Compaction with ${model} failed. Trying fallback model ${next}…`,
    ({ model, next }) => `模型 ${model} 压缩失败，改用备用模型 ${next}…`
  ],
  existingJob: ["This session already has a compaction job.", "该会话已有压缩任务。"],
  preparingFold: ["Preparing a mechanical fold…", "正在准备机械折页…"],
  preparingOfficial: ["Preparing official compaction…", "正在准备官方压缩…"],
  preparingModel: ["Preparing compaction…", "正在准备压缩…"],
  queuedJob: ["Queued. Compaction will start after the current model or tool step.", "已排队，当前模型或工具步骤结束后压缩。"],
  missingRescue: [
    "The official summarizer failed and no rescue model is available. Choose a compaction model in Settings → Compaction.",
    "官方摘要器失败，且没有可用的救援模型：请先在设置 → 压缩管理 中选择压缩模型。"
  ],
  officialNotReady: ["The official Compact backend is not ready.", "官方 Compact 后端尚未就绪。"],
  officialRunning: ["Compacting with the official summarizer…", "正在用官方摘要器压缩…"],
  officialDone: ["The official summarizer finished compaction.", "官方摘要器压缩完成。"],
  officialNoModel: ["The official summarizer is unavailable and this conversation has no usable model.", "官方摘要器不可用，且当前对话没有可用的模型。"],
  foldRunning: ["Folding history locally…", "正在机械折页…"],
  tooLittleToFold: ["Not enough history to fold safely. Recent messages were kept.", "可安全折叠的历史不足，已保留最近消息。"],
  foldCancelled: ["Fold cancelled. No unfinished card will be written.", "折页已取消，未完成的卡片不会写入。"],
  modelRunning: ["Compacting context…", "正在压缩上下文…"],
  contextRouteMismatch: ["Conversation model metadata does not match the active route.", "上下文模型元数据与实际路由不一致。"],
  contextWindowUnknown: ["The current conversation model has no known context window.", "当前对话模型没有可确认的上下文容量。"],
  fixedOverhead: [
    "The system prompt, tool definitions, and output reserve leave too little room. Reduce the tools or choose a model with a larger context window.",
    "系统提示词、工具定义和输出预留已占满目标模型空间，仅压缩消息无法容纳；请减少工具或选择更大上下文模型。"
  ],
  tooLittleToCompact: ["Not enough history to compact safely. Recent messages were kept.", "可安全压缩的历史不足，已保留最近消息。"],
  retainedOverhead: [
    "Recent messages, the system prompt, and tools exceed the target model’s budget. Reduce the tools or choose a model with a larger context window.",
    "保留的最新消息、系统提示和工具已超出目标模型预算；请减少工具或选择更大上下文模型。"
  ],
  generatingSummary: ["Generating a summary…", "正在生成摘要…"],
  chunkProgress: [({ completed, total }) => `Compacting chunk ${completed}/${total}…`, ({ completed, total }) => `正在分块压缩 ${completed}/${total}…`],
  modelDone: ["Compaction complete (estimated from current messages and tools).", "压缩完成（按当前消息和工具估算）。"],
  modelCancelled: ["Compaction cancelled. No unfinished summary will be written.", "压缩已取消，未完成的摘要不会写入。"],

  meterSurfaceMismatch: ["compaction: token-meter surface does not match the current session surface", "压缩：token 计量器记录的消息与当前会话不一致"],
  sessionOpenTurn: ["manual compaction: the session already has an open turn", "手动压缩：该会话已有正在进行的回合"],
  sessionNoTurn: ["compactRegion: no open turn — automatic compaction events must be enclosed in a turn", "压缩：没有正在进行的回合，自动压缩事件必须在回合内记录"],
  persistenceCheckpoint: ["manual compaction durability checkpoint failed", "手动压缩未能将结果写入会话日志"],
  commitResultMissing: ["compaction committed without a result", "压缩已提交，但没有返回结果"],
  commitNotClean: ["manual compaction did not commit cleanly", "手动压缩未能正常提交"],
  selectedHistoryChanged: ["the compacted history changed during manual compaction", "待压缩的历史在手动压缩期间发生了变化"],
  noSmallerManualSummary: ["manual compaction could not produce a smaller summary", "手动压缩未能生成更短的摘要"],
  compactionLock: ["compaction: compaction already in progress; the session compaction lock is already active", "压缩：已有压缩正在进行，该会话的压缩锁未释放"],
  startSeqMissing: [({ start }) => `compactRegion: start seq ${start} not found in surface`, ({ start }) => `压缩：当前上下文中找不到起始序号 ${start}`],
  endSeqMissing: [({ end }) => `compactRegion: end seq ${end} not found in surface`, ({ end }) => `压缩：当前上下文中找不到结束序号 ${end}`],
  reversedSeqRange: [
    ({ start, startIdx, end, endIdx }) => `compactRegion: start seq ${start} (position ${startIdx}) is after end seq ${end} (position ${endIdx}) on the surface`,
    ({ start, startIdx, end, endIdx }) => `压缩：起始序号 ${start}（位置 ${startIdx}）在结束序号 ${end}（位置 ${endIdx}）之后`
  ],
  unbalancedStart: [
    ({ start }) => `compactRegion: start seq ${start} is not a balanced boundary (would split a step's tool-call/result pair)`,
    ({ start }) => `压缩：不能在起始序号 ${start} 处分割步骤中的工具调用及其结果`
  ],
  unbalancedEnd: [
    ({ end }) => `compactRegion: end seq ${end} is not a balanced boundary (would split a step, or the step is still open)`,
    ({ end }) => `压缩：不能在结束序号 ${end} 处分割步骤，或该步骤尚未结束`
  ],
  surfaceChangedBefore: ["compaction: selected surface changed before summarization began", "压缩：选中的消息在生成摘要前发生了变化"],
  framedSummaryTooLarge: [
    ({ summary, original }) => `summary is not smaller than the shadowed content (${summary} estimated framed tokens >= ${original})`,
    ({ summary, original }) => `摘要未能缩短原文（加上摘要提示后估计 ${summary} tokens，不少于原文的 ${original} tokens）`
  ],
  surfaceChangedDuring: ["compaction: session surface changed during summarization", "压缩：生成摘要期间，会话中的消息发生了变化"],
  spanInvalid: ["compaction: the selected span is no longer a valid replacement target", "压缩：选中的消息范围已无法替换"],
  spanChanged: ["compaction: the selected span changed during summarization", "压缩：选中的消息范围在生成摘要期间发生了变化"],
  spanRewritten: ["compaction: the selected span was rewritten during summarization", "压缩：选中的消息在生成摘要期间被重写"],
  inputBudgetSmall: ["The compaction model has too little room for input.", "压缩模型可用输入空间太小。"],
  insufficientWindow: ["The compaction model has an unknown context window or one smaller than 8K.", "压缩模型没有可确认的上下文容量，或容量小于 8K。"],
  invalidOutputLimit: ["The compaction output limit is invalid.", "压缩输出上限无效。"],
  selectModel: ["Choose a compaction model in Settings first.", "请先在设置中选择压缩模型。"],
  compactionRouteMismatch: ["Compaction model metadata does not match the active route.", "压缩模型元数据与实际路由不一致。"],
  chooseNewEffort: ["The selected compaction model does not support this reasoning level. Choose a different level.", "所选压缩模型不支持这个推理级别，请重新选择。"],
  noCompactableContent: ["There is no content to compact.", "没有可压缩的内容。"],
  singleProgress: ["The context fits in one request. Compacting…", "上下文可一次容纳，正在整段压缩…"],
  multiProgress: [
    ({ chunks }) => `Compacting in ${chunks} chunks to fit the model’s context window…`,
    ({ chunks }) => `按压缩模型容量自动分为 ${chunks} 块，正在压缩…`
  ],
  outputIncomplete: [({ kind }) => `Compaction output did not finish: ${kind}`, ({ kind }) => `压缩输出未完整结束：${kind}`],
  emptySummary: ["The compaction model returned an empty summary.", "压缩模型返回了空摘要。"],
  summaryNotShorter: ["The summary did not shorten the content. The original context was kept.", "摘要没有缩短内容，已保留原始上下文。"],
  summaryExceedsBudget: ["The summary exceeds the target model’s available context. The original context was kept.", "摘要超出目标模型的可用空间，已保留原始上下文。"],
  cannotRechunk: ["The available context window is too small to split the input further. The original context was kept.", "实际可用上下文过小，无法继续分块；原始上下文已保留。"],
  noSmallerChunks: ["The chunks could not be split further. The original context was kept.", "无法进一步缩小分块，原始上下文已保留。"],
  rechunkProgress: ["The model’s available context is smaller than expected. Splitting oversized chunks…", "模型实际上下文受限，正在缩小超限分块…"],
  mergeProgress: ["Merging summaries while keeping open tasks and key details…", "正在合并摘要，保留待办和关键细节…"],
  mergeLimit: ["Too many chunks to merge within the allowed number of passes. The original context was kept.", "上下文分块过多，无法在限定层数内合并；原始上下文已保留。"],
  mergeNotShorter: ["Merging the chunks did not shorten the summary.", "分块合并未能继续缩短。"],

  sizeTiny: ["Tiny (≈200 tok)", "极小（≈200 tok）"],
  sizeSmall: ["Small (≈2k tok)", "小（≈2k tok）"],
  sizeMedium: ["Medium (≈100k tok)", "中（≈100k tok）"],
  sizeLarge: ["Large (≈300k tok)", "大（≈300k tok）"],
  sizeFull: ["Full (≈900k tok)", "全量（≈900k tok）"],
  probeNoModel: ["This model is not configured.", "没有配置这个模型。"],
  probeNoLlm: ["The host has no available LLM service.", "当前 Host 没有可用的 llm 服务。"],
  probeNoInfo: ["Could not resolve model information.", "解析不到模型信息。"],
  probeUnsupportedEffort: [
    ({ effort, available }) => `This model does not support reasoning level "${effort}". Available levels: ${available}.`,
    ({ effort, available }) => `该模型不支持推理级别“${effort}”（可用：${available}）。`
  ],
  probeOversize: [
    ({ input, output, window }) => `About ${input}k input tokens plus a ${output}-token output budget exceeds the model’s ${window}k context window.`,
    ({ input, output, window }) => `输入约 ${input}k tok + 输出预算 ${output} 超过该模型的 ${window}k 窗口，这一档测不了它。`
  ],
  probeTryFit: [({ label }) => ` Try ${label} instead.`, ({ label }) => `改用「${label}」这一档。`],
  probeNoneFit: [" Even the smallest size does not fit.", "该窗口连最小档都放不下。"],
  probeCancelled: ["Probe cancelled.", "已取消。"],
  probeIncomplete: ["The request did not finish normally.", "请求未正常结束。"],
  probeEmpty: ["The model returned no content.", "模型返回了空内容。"],

  thresholdNoWindow: ["the current model has no known context window", "当前模型没有可确认的上下文容量"],
  thresholdHeadroomLimit: [
    ({ headroomTokens, contextWindow }) => `headroom of ${headroomTokens} leaves no room in the ${contextWindow}-token window`,
    ({ headroomTokens, contextWindow }) => `预留空间 ${headroomTokens} 已吃满窗口 ${contextWindow}`
  ],
  thresholdOutputLimit: [
    ({ reservedTokens, contextWindow }) => `reserving ${reservedTokens} output tokens leaves no room in the ${contextWindow}-token window`,
    ({ reservedTokens, contextWindow }) => `输出预留 ${reservedTokens} 已占满窗口 ${contextWindow}`
  ],
  thresholdNoData: ["not enough information", "参数不足"],
  thresholdUnavailable: [({ cause }) => `Threshold: unavailable (${cause})`, ({ cause }) => `触发线：无法计算（${cause}）`],
  thresholdHeadline: [
    ({ thresholdTokens, thresholdPercent, contextWindow, cappedBy }) => `Threshold: ${thresholdTokens} tok (${thresholdPercent}% of ${contextWindow}) · set by ${cappedBy === "headroom" ? "headroom" : "trigger ratio"}`,
    ({ thresholdTokens, thresholdPercent, contextWindow, cappedBy }) => `触发线：${thresholdTokens} tok（窗口 ${contextWindow} 的 ${thresholdPercent}%）· 由${cappedBy === "headroom" ? "预留空间" : "触发线比例"}决定`
  ],
  thresholdFormula: [
    ({ contextWindow, ratio, byRatio, headroomTokens, byHeadroom }) => `  min(window ${contextWindow} × ${ratio}% = ${byRatio}, window − headroom ${headroomTokens} = ${byHeadroom})`,
    ({ contextWindow, ratio, byRatio, headroomTokens, byHeadroom }) => `  min(窗口 ${contextWindow} × ${ratio}% = ${byRatio}, 窗口 − 预留空间 ${headroomTokens} = ${byHeadroom})`
  ],
  thresholdRetain: [
    ({ retainTokens, retain, messageBudget, retainClamped }) => retainClamped
      ? `  Retain: ${retainTokens} tok · reduced because ${retain}% of the ${messageBudget}-token message budget would leave no history to compact`
      : `  Retain: ${retainTokens} tok (${retain}% of the ${messageBudget}-token message budget)`,
    ({ retainTokens, retain, messageBudget, retainClamped }) => retainClamped
      ? `  保留：${retainTokens} tok · 已下调，按消息预算 ${messageBudget} 的 ${retain}% 保留会让保留段吞掉全部可压区域`
      : `  保留：${retainTokens} tok（消息预算 ${messageBudget} 的 ${retain}%）`
  ],
  serviceDescription: ["Dedicated-model compaction plus local mechanical folding.", "独立压缩模型与本地机械折页。"],
  serviceSummary: ["Merged compaction service.", "统一上下文压缩服务。"],
  pluginLoaded: [({ version }) => `v${version} loaded`, ({ version }) => `已加载 v${version}`]
};

export function hostText(locale, key, params) {
  const entry = messages[key][locale === "zh" ? 1 : 0];
  return typeof entry === "function" ? entry(params) : entry;
}

export function hostMessage(key, params) {
  return { key, params };
}

/** Attach a translatable message without changing the original error's type, code, or cause. */
const localizedErrors = new WeakMap();

export function markHostError(error, key, params) {
  localizedErrors.set(error, hostMessage(key, params));
  return error;
}

export function hostError(locale, key, params, options) {
  return markHostError(new Error(hostText(locale, key, params), options), key, params);
}

export function hostErrorText(error, locale) {
  const local = localizedErrors.get(error);
  return local ? hostText(locale, local.key, local.params) : error instanceof Error ? error.message : String(error);
}

/** Let the existing error-chain renderer format causes while only translating our own errors. */
export function localizedErrorTree(value, locale) {
  const copies = new WeakMap();
  const visit = (error) => {
    if (!(error instanceof Error)) return error;
    if (copies.has(error)) return copies.get(error);
    const copy = Object.create(error);
    copies.set(error, copy);
    Object.defineProperties(copy, {
      message: { get: () => hostErrorText(error, locale) },
      cause: { get: () => visit(error.cause) },
      ...(error instanceof AggregateError ? { errors: { get: () => error.errors.map(visit) } } : {})
    });
    return copy;
  };
  return visit(value);
}
