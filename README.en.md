# dsh-go-token-usage

[中文](README.md) | English

View token usage in the Plugins tab of [dsh-go](https://github.com/ccch1mneyyy/dsh-Go). The plugin starts with the current host's DSH sessions. You can also enable **Codex CLI, Antigravity CLI and Claude Code** individually. The panel, composer strip and per-turn notes all use local data.

<p align="center">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/controls.en.png" width="323" alt="Example layout of the client selector and quick actions">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/preview.en.png" width="323" alt="Usage card with sample data for four clients">
</p>

[Find the plugin in the app (earlier version)](https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/panel.jpg)

## Install or upgrade

Run these commands on the DSH Web host as the user that runs the engine. Install `dsh` and `pnpm` first.

```sh
npx dsh-go-token-usage@latest install
npx dsh-go-token-usage@latest status
```

Switch hosts or reopen the app to reload the plugin list. Restart DSH Web after a code or bridge update. Explicitly disabled plugins stay disabled until you enable them in the plugin manager.

- The phone's built-in engine includes the bridge. SSH hosts need a bridge and the installer can fetch it. DSH Remote connections do not display native plugins.
- With a bridge in place, run `dsh plugin --profile web add dsh-go-token-usage` or use the installer's `plugin` command. Use `bridge` for the bridge alone and `install --no-bridge` to skip it.
- Preview changes with `install --dry-run`. The default `--profile` is `web`. Use `--from` for an npm spec, tarball or directory. Local directories are copied to `$DSH_HOME/dsh-go/plugins/dsh-go-token-usage` before registration.
- The installer checks each file from the [pinned bridge release](https://github.com/ccch1mneyyy/dsh-Go/tree/a043d6df6afbe773ac643c2e166096b5beec5675/runtime/bridge/dsh-go-bridge) against its SHA-256 digest. It backs up and migrates the unmodified previous release while preserving custom and separately installed bridges. If an older bridge returns HTTP 400 on DSH 0.3, check `status`. Use `bridge --force` only if you intend to replace local changes. The installer keeps `dsh-go-bridge.bak-<timestamp>` and attempts to restore it on registration failure. It always leaves the phone's built-in bridge in place.

## Open a conversation sidebar

Install once per host. In DSH Go, open **Plugins → Token usage** in a DSH, Codex or Antigravity conversation. DSH also works through ACP. The app keeps its built-in Usage tab.

External panels require a compatible app and bridge, with DSH Web reachable on the same connection. Tested with DSH Go 2.3.3 and bridge 0.5.0. The installer pins the older bridge 0.4.0, which may show the panel only in DSH. With a newer bridge already in place, use `install --no-bridge` for just the plugin.

DSH opens on **All**. Codex and Antigravity default to their own client when enabled. Choose **All** for a combined report. Opening the panel does not grant access to other logs. The strip, per-turn notes and peak-rate panel stay in native DSH conversations.

The client filter changes lifetime and period totals. **This chat** always follows the open conversation and names its source when you switch clients. Other devices viewing the same conversation follow your selection until the host service restarts. With **All** selected, client shares appear below the 30-day summary.

## Select clients

Initially the plugin checks external log directories for existence and access. Expand **Multi-client usage** or the detection prompt to choose clients. **Enable all** also covers clients detected later. Upgrades keep saved choices. If you enabled only Codex and Antigravity before, you can now enable Claude separately.

| Client | Default log location | Directory override |
|---|---|---|
| DSH | `$DSH_HOME/sessions/` | `DSH_HOME` sets the engine home |
| Codex CLI | `${CODEX_HOME:-~/.codex}/sessions/**/*.jsonl` | `DSH_TOKEN_USAGE_CODEX_DIR` |
| Antigravity CLI | `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/conversations/*.db` | `DSH_TOKEN_USAGE_ANTIGRAVITY_DIR` |
| Claude Code | `${CLAUDE_CONFIG_DIR:-~/.claude}/projects/**/*.jsonl` | `DSH_TOKEN_USAGE_CLAUDE_DIR` |

Without a saved choice you can set `DSH_TOKEN_USAGE_SOURCES=codex,claude` or `all` before starting the engine. The client menu lists enabled clients with detected or retained data. Choose **All** for their shares of lifetime usage. Disabling a client removes its contribution from totals and keeps its local history. Engines sharing a `DSH_HOME` share saved choices. The plugin rechecks them before copying or exporting.

**This chat** follows the open conversation. Missing records show a dash. When filtering to a different client, the panel names the current chat’s client and exports omit the out-of-scope chat. DSH subagents contribute to time windows and lifetime totals.

## Read the numbers

- **Tokens** add up uncached input, cache reads, cache writes and output. Reasoning already included in output is counted once. Today and the 7-day and 30-day windows follow the host's local date. Daily averages use days with records.
- **Hit rate** is `cache reads ÷ (uncached input + cache reads + cache writes)` for calls reporting the required counters. The panel shows up to two decimal places and preserves the distinction between very small values and zero, or near-total and complete hits. With partial coverage, see **Reported hit rate** and **Reported / calls**. Calls with an unknown denominator contribute to usage but are excluded from both sides of the rate. A dash means no usable denominator.
- Open **Quick actions** for **Copy stats**, **Create card**, **Verify** and **Refresh**. In dsh-go 1.9.2, buttons fit two per row from 284 dp of usable space at the default text size. Narrow panels and large text can trigger a single column. Copied text includes full counts, cache reads and the denominator. Each image belongs to its chat and filter. Take a screenshot to save it. Older bridges may initially show a placeholder.
- **Verify** rereads the selected logs and compares token categories, calls, days, models and cache coverage per session. Retained history from missing or shortened logs appears separately. If logs change during verification, retry after they settle. Long checks continue in the background and update the open panel when complete.
- The strip and notes show chat, daily and per-turn usage. If the price label would displace a count, the icon still shows the rate period. The price panel uses Beijing time with a 2026–2027 holiday calendar. Outside that range, uncertain peak labels and countdowns are hidden. The price table is a local snapshot. See [DeepSeek pricing](https://api-docs.deepseek.com/quick_start/pricing/) for current rates.

## Data and privacy

The plugin runs offline. It reads external logs only for enabled clients and stores no chat text or credentials. Local settings, counts, timestamps, model names, file paths and deduplication identifiers live under `$DSH_HOME/cache/dsh-go-token-usage/`. Each host and DSH home has a separate ledger. Previously recorded usage can survive log deletion. The plugin cannot recover logs that disappeared before the first scan without a cache.

Large histories may take time to scan after installation or a parser upgrade. Open panels check for changes every 20 seconds and retry temporary database or file locks. **Refresh** immediately retries failed reads, including indexes whose access permissions have been restored. The UI distinguishes absent data, recorded zero usage, cached history, partial results and read failures.

Image generation requires Python 3 and Pillow on the host. Set `DSH_TOKEN_USAGE_PYTHON` to a trusted interpreter's absolute path if needed. English labels are used when a Chinese font is unavailable. The plugin keeps the latest three cards and those cached by panels under `assets/`. If several hosts share a plugin directory, cleanup skips other hosts’ cards until those hosts exit. Only the placeholder ships with the package.

<details>
<summary>Accounting and compatibility</summary>

- DSH follows engine settlement rules across JSONL and zstd log generations. A later settlement for one attempt replaces the earlier value. Separately billed retries count. Inherited prefixes and compaction summaries are excluded. Session copies count once. Missing cache denominators in older indexes can be recovered from readable logs or matching day and turn breakdowns.
- By default, Codex streams each log up to its size at the start of the scan, including large logs with images and tool output. The next refresh picks up new entries. Explicit file size limits still apply.
- Codex skips lines over 32 MiB, marks the scan as “Partial” and continues counting later usage. If oversized lines total more than 1 GiB, usage records exceed 128 MiB or a log exceeds two million lines, the scan stops for that file. The panel flags the problem and keeps any previously recorded usage.
- Codex combines cumulative and per-call `token_count` samples to handle status echoes, counter resets and forked histories. Cached input is split out of inclusive input. A single missing read can be recovered on its original date when cumulative totals and matching per-call counters identify it. If a fork lacks a first-call sample and its totals could include copied history, the plugin keeps the confirmed increment, flags the log as partial and excludes that call from the hit rate.
- Antigravity reads `gen_metadata` via read-only `node:sqlite` with active WAL support. If a nonempty WAL has no shared memory file, the plugin keeps the last reading and retries later. Missing SQLite support affects only this client.
- Claude merges streaming snapshots per response. It uses total cache creation when available and sums the two TTL counters otherwise. If a block lacks its message ID, Claude uses unambiguous request IDs or block UUIDs from the logs to match it. The index stores digests of these identifiers. Conflicts are flagged as partial. Exports without stable IDs may still contain undetectable duplicates.
- Antigravity and Claude deduplicate responses across files. Stable response IDs and recorded counters let the plugin select the more complete reading per response across copies of a database and join Claude blocks written to separate logs. File totals alone cannot reveal individual calls in older caches.
- The external index defaults to a 64 MiB limit. When space runs low, it drops optional per-response readings from older, readable logs first. If the totals still exceed the limit, the plugin keeps the previous index and displays a warning.
- DSH uses `index.json` v11 and reads v6–v10. External clients use `external-index.json` v1 with settings in `external-config.json`. Newer formats and files belonging to a different user are protected from replacement.
- The plugin requires Node 22.19+ and a compatible DSH host. DSH `0.3.0-rc.2` and `0.4.0-rc.1` both declare Node `^24.22.3 || >=26.13.1`. On Android proot and FUSE the scanner checks actual file types and supports links within the log root. Set `DSH_HOME` to an ordinary writable directory. Use WSL on Windows because the installer cannot execute `.cmd` or `.bat` shims directly.

</details>

## Uninstall

```sh
dsh plugin --profile web remove dsh-go-token-usage
```

<details>
<summary>Development and releases</summary>

```sh
npm install
npm test
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" "$PWD" --load
node scripts/release.mjs <version> --dry-run
node scripts/release.mjs <version>
```

`npm test` starts with reference and inode identity checks. The release script requires a clean worktree, a higher version, a nonempty changelog entry and an unused tag. It checks the branch against the remote and pushes the commit and tag atomically. The default branch is `main`, configurable with `--branch`. GitHub Actions publishes the npm package and GitHub Release.

</details>

## License

[MIT](LICENSE). The installer downloads the bridge from [dsh-Go](https://github.com/ccch1mneyyy/dsh-Go).
