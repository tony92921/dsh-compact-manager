# Compaction manager for DeepSeek Harness

English · [简体中文](README.md)

Compaction manager adds model-based summaries and local mechanical folding to DeepSeek Harness. Either engine can run automatically, and the context popup above the composer has separate buttons for each manual action.

## Install and choose a language

```sh
dsh plugin add dsh-compact-manager
```

Keep `@deepseek-ai/dsh-compaction-basic` enabled; this plugin uses its compaction transaction, session log, and safety checks. To try a local development build, use **Plugins → Add plugin** and select the built checkout instead of installing the published package.

Open **Settings → Compaction manager → Plugin language** (**设置 → 压缩管理 → 插件语言** in Chinese). Choose **Follow Harness**, **English**, or **简体中文**. The choice is saved to the active profile and applies without reloading the Web UI. Follow Harness uses its active language when available; unsupported languages fall back to English. In the native app, open **Compact / 压缩** above the composer and find **Plugin language / 插件语言** in the panel. The equivalent plugin config values are `locale: auto`, `locale: en`, and `locale: zh`.

This choice controls the plugin interface and new status messages, not the language of model-generated summaries, provider errors, or entries already written to session history. Plugin Manager metadata and native navigation labels follow their respective app language.

## Choose how context is compacted

- **Model compaction** sends eligible history to a model and can consume tokens. In **rescue** mode the built-in summarizer goes first; after the configured number of consecutive failures the plugin tries the primary fallback model. In **direct** mode it skips the built-in summarizer. Either mode can try a second fallback if the first configured model fails. Cancelling does not trigger a fallback, and a partially committed transaction is not retried.
- **Mechanical compaction** replaces older history with a short structured card locally, without a model request. Recent messages are preserved. Folding cannot be undone in the UI, but the original events remain in the append-only session log and can be located by sequence number. The second-click confirmation is on by default in the Web UI.
- The **automatic engine** setting controls pressure-triggered compaction and overflow recovery. It does not turn the Web **Manual model compaction** button into a fold or the mechanical button into a model request.

### Settings

| Tab | What it controls |
| --- | --- |
| Auto compaction | Engine, trigger ratio, reserved headroom, and how much recent history to keep; includes a preview for the current model. |
| Model | Rescue or direct mode, fallback models, reasoning levels, and connection tests. Tests send real compaction requests. The smallest size is a quick connectivity check; larger sizes can consume substantial tokens. |
| Mechanical | Trimming large unsent tool results, optional PNG excerpts for image-capable models, and manual fold confirmation. |
| Status | Counts, estimated token savings, and recent runs for model and mechanical compaction. |

Settings save automatically. A failed save is shown in the panel.

### Commands

- `/compact-manager status` reports the effective threshold and statistics.
- `/compact-manager ledger` (alias `mechanical`) folds history once.
- `/compact-manager saviour` requests model compaction; `/compact-manager auto` selects by availability.
- Prefer the Web popup if you want to confirm a manual fold before it runs.

## Develop

```sh
npm ci
npm run build
npm test
npm run probe
```

Edit Web copy in `locale/web.en.json` and `locale/web.zh.json`, keeping keys and named placeholders aligned. The build inlines these catalogs into `lib/client.js`; do not edit the generated bundle by hand. Bundle titles and descriptions live in `locale/en.json` and `locale/zh.json`.

MIT. See [NOTICE](NOTICE) for bundled code and artwork attribution.
