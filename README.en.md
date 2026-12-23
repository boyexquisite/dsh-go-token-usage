# dsh-go-token-usage

[中文](README.md) | English

Native multi-client token usage for the dsh-go phone app (the upstream `ccch1mneyyy/dsh-Go` repository disappeared from GitHub on 2026-12-23; this plugin keeps working): a status strip above the composer, a panel in the chat's Plugins tab, a note under every reply, and a generated usage card. Counts local DSH session logs by default and optionally adds **Codex CLI** and **Antigravity CLI** local history with unified totals, per-client filtering, and client share breakdown. The strip also ends with DeepSeek's peak/off-peak tag, and a price-table panel comes with it. Every number comes from local logs — no network at runtime, no estimates.

<p align="center">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/panel.jpg" width="300" alt="The panel in the app's Plugins tab">
</p>

The generated usage card (sample data):

<p align="center">
  <img src="https://raw.githubusercontent.com/boyexquisite/dsh-go-token-usage/main/docs/preview.png" width="260" alt="Generated usage card (sample data)">
</p>

## Features

| Where | What |
|---|---|
| Status strip | `Chat 8.8M · today 245M · off-peak` — the tail is DeepSeek's peak/off-peak tag (the icon swaps between coin and warning); tap to open the panel |
| Panel | Client filter `[ All ] [ DSH ] [ Codex ] [ Antigravity ]` (uninstalled clients hidden); all time / client share / this chat (DSH) / today / last 7 days / last 30 days, hit rate, daily average, days covered, today's models labelled official / relay / subscription / Codex / Antigravity |
| Peak rate panel | Current tier, next switch, and flash / pro prices for input / cache hit / output (CNY in the zh UI, USD in the en UI) |
| Turn note | Tokens and cache hits of each reply (just tokens when a relay reports no cache counters at all) |
| Generate image | Draws a portrait card on the host and shows it at the bottom of the panel (a placeholder until you generate it) — screenshot to share (needs `python3` + Pillow) |
| Verify | Re-counts the raw logs and compares with the panel |

## Install

```sh
npx dsh-go-token-usage install
```

or straight into a profile:

```sh
dsh plugin --profile web add dsh-go-token-usage
```

On a remote host (server / PC) prefer the installer above, or install the dsh-go bridge first — without it the native surfaces are not rendered. Re-running the installer upgrades an older install; `--force` reinstalls. Then switch hosts (or reopen the app) once so it re-reads the plugin inventory.

The installer also accepts three subcommands — `bridge` (bridge only), `plugin` (plugin only), `status` (show what is installed) — and the flags `--profile <name>`, `--from <npm spec/tarball/dir>`, `--bridge-from <dir>`, `--no-bridge`, `--force`, `--dry-run` (print the plan only). **`--force` overwrites installed files (including local hardening applied to the bridge), so avoid it unless you really need it** — before reinstalling the bridge it backs the old one up to `<bridgeDir>.bak-<timestamp>`, lists files that differ from the pin, and restores it if the swap fails. The phone engine's built-in bridge (when `/etc/dsh-app/runtime.json` exists) is never replaced by `--force`.

## Notes

- **Needs the dsh-go bridge**: native surfaces only render on hosts that serve it — the phone's own engine ships it; for a remote host run `npx dsh-go-token-usage install` (by default the bridge comes from upstream GitHub; with upstream gone use `--bridge-from` or `DSH_GO_BRIDGE_REPO`, see the end of this file). **DSH Remote** connections do not show them.
- **Re-read after install**: switch hosts in the app (or reopen it). Manifest changes are picked up automatically; changes under `lib/` need an engine restart.
- **Generate image**: needs `python3` + Pillow and a CJK font on the host (set `DSH_TOKEN_USAGE_PYTHON` to an absolute path if it lives somewhere unusual; like PATH lookups, the override must not be writable by another user, and a relative path is ignored) (Noto CJK / WenQuanYi / Microsoft YaHei / PingFang; with no CJK font at all it automatically draws the English labels instead of tofu). It tells you when Python/Pillow is missing. Drawing is deferred, so a slow render does not lose the tap. The card shows only in the chat that generated it; PNGs stay in the package's `assets/` (latest three kept, and images other chats are still showing are protected). There is no long-press save in the app, so screenshot it.
- **This host only (optional multi-client sources)**: counts this `$DSH_HOME` by default; other hosts count separately. Subagents count in the windows and total, not in "this chat". External sources (**Codex CLI** and **Antigravity CLI**) are **opt-in**: before enabling, the panel discloses the exact read-only paths and lets you enable or dismiss them (or opt in via `DSH_TOKEN_USAGE_SOURCES=all|codex,antigravity` / plugin options). Once enabled, the client filter and client share breakdown appear; "This chat" always keeps DSH session semantics and uninstalled clients are hidden.
- **Custom directories & environment variables**: Codex defaults to `${CODEX_HOME:-~/.codex}/sessions/**/*.jsonl` (override with `DSH_TOKEN_USAGE_CODEX_DIR`); Antigravity defaults to `${ANTIGRAVITY_APP_DATA_DIR:-~/.gemini/antigravity-cli}/conversations/*.db` (override with `DSH_TOKEN_USAGE_ANTIGRAVITY_DIR`), opened strictly read-only with WAL compatibility so running clients are unaffected.
- **Explicit status boundaries**: the panel and share table separate "No data", "Read failed", "Zero", and "Not detected". A corrupt file, unreadable external folder, or host without built-in `node:sqlite` only flags that source and never breaks the plugin.
- **First run takes a few seconds**: the initial scan of existing sessions takes about 5–10 s depending on log size; numbers appear shortly after. The first cold scan reads each zstd log file whole (decompression itself is streamed), so the memory peak is about the size of the largest single log file (the per-file cap defaults to 128MB).
- **The panel names data gaps**: unreadable directories show "N dir(s) unreadable — new logs may be missing"; damaged cache records show "N cache record(s) corrupt — history may be incomplete".
- **Hit rate**: exact when every call reported cache counters; `≈xx%` when only some did (a single relay call no longer blanks the whole number, and a relay is never read as 0%); "—" only when nothing reported them. Unreported reasoning shows "—".
- **Logs can vanish without zeroing history**: everything the plugin has read is kept in its own cache, so cleaning up logs or deleting a chat keeps the numbers and the panel says "N log(s) gone — history kept from cache". Logs that vanished before the plugin ever read them (for example, cleaned up before installing) cannot be recovered; the panel then says "No session logs here — live calls only" instead of silently showing 0. Switching `$DSH_HOME` means a different ledger; days follow the host's local time zone.

## Compatibility

- Plugin host half: DSH `0.2.1-rc.2` – `0.2.x` (`assistant/attempt`, `message.source`, `session/end-seed` exist since 0.2.1-rc.2); tested on DSH 0.2.2-rc.1;
- the native surfaces additionally need the dsh-go bridge (adapted and verified against `@deepseek-ai/dsh-web-app@0.2.2-rc.1`): the phone's own engine ships it, the installer adds it to a remote host;
- Node 22.19+ (uses the `zlib` zstd decoder; DSH 0.2.2 itself requires Node 24.9+);
- native surfaces do not show over DSH Remote connections (app limitation).

## Special environments (rooted Android / proot / wireless debugging)

- **proot / Android FUSE**: `readdir`'s `d_type` is unreliable there (a regular file can be reported as a symlink), so the scan always confirms types with `stat` and follows links; when a filesystem has no usable ctime the scan falls back to mtime + size.
- **Root**: the plugin only reads/writes session logs and its cache under `$DSH_HOME`; no network, no credentials. Cache files are `0600`, the cache directory `0700`. Running the installer as root prints a reminder to make sure the DSH engine runs as the same user, otherwise it may not be able to read what was installed.
- **Wireless debugging / ADB**: installing through `adb shell` or a root shell can leave files owned by another user; run `dsh plugin --profile web add …` as the engine's user instead. The plugin listens on no port and exposes no service.
- **Installer supply chain**: the bridge is downloaded from a pinned commit and every file is checked against an embedded SHA-256; a custom `DSH_GO_BRIDGE_REF` skips that check and says so; `dsh`/`pnpm` are resolved only from non-world-writable PATH directories.
- **Upstream is gone (2026-12-23)**: the GitHub account `ccch1mneyyy` (repos `dsh-Go`, `dsh-go-market`) now answers 404, so the installer's default download no longer works and the pinned commit `c36fe8c` (bridge 0.4.0) is not present byte-for-byte in any surviving mirror. The hash manifest was not relaxed to make installs "work"; instead there are three ways out:
  - `--bridge-from <dir>`: take the files from a bridge directory already on this machine, still checking each file against the pin and rejecting the whole copy on any mismatch (locally hardened copies are refused);
  - `DSH_GO_BRIDGE_REPO=<owner/repo>`: use a mirror that still holds the pinned bytes; verification is by content, so a mirror that differs is rejected too;
  - the phone's own engine ships the bridge and needs no install.
  A 404 is also no longer retried three times — it fails at once and prints those options.
- **Hostile files**: a session path that is a FIFO, a device, a huge file or a symlink to one is skipped safely (128MB per log, 32MB per line, 64MB cache caps), so it cannot hang the engine or exhaust memory; the panel says why something was skipped.
- **Read-only filesystem / no permission**: readable sessions still count; a cache that cannot be written only costs a rescan, the panel keeps working.
- **Root and app uid mixed**: a cache owned by another user is reported ("cache owner mismatch — history may be incomplete") and is never overwritten; the installer does not change ownership (running as root only prints a warning): run the engine as the same user that installed the plugin, or `chown -R` the files yourself.
- **No HOME / no passwd entry**: `$DSH_HOME` → `HOME` → `USERPROFILE` → `os.homedir()` → cwd, so the plugin never fails to mount; setting `DSH_HOME` explicitly is still recommended on Android.
- **ADB / local-directory install**: `--from <dir>` is copied to `$DSH_HOME/dsh-go/plugins/<name>` before installing, so the engine is never pointed at an npx cache, ADB temp directory or private directory through a `link:`.
- **Android without /tmp**: image temporary files fall back to a `tmp/` under the cache dir; the 20s poll does not rewrite the cache when nothing changed (battery/fuse friendly).
- **Windows**: the installer does not support Windows (it only executes `.exe`/`.com`, not the `.cmd`/`.bat`/extensionless shims npm creates, and exits with an error). Use WSL to install, or copy the package directory to `$DSH_HOME/dsh-go/plugins/<name>` and run `dsh plugin --profile web add <dir>` manually.
- **`DSH_HOME` must not point at pseudo filesystems**: `/proc`, `/sys` and `/dev` reject ordinary mkdir and Node's recursive mkdir can spin forever there; the installer detects this and fails fast with a message — use a normal directory.

## Privacy

No account, key, OAuth token, or credential is read, and nothing is sent over the network at runtime (the installer downloads the dsh-go bridge once during installation). DSH reads only `usage` counters and model names from `$DSH_HOME/sessions`. External sources are off by default; after opt-in they read only `token_count` counters and model names from `~/.codex/sessions/**/*.jsonl`, and `ModelUsageStats` counters, models, and step timestamps from `~/.gemini/antigravity-cli/conversations/*.db` in strict read-only mode (never chat text). Exported images and the separate external cache (`external-index.json` and `external-config.json`, mode `0600`) stay local.

<details>
<summary>Details and known limits</summary>

- Unified totals: every source normalizes to `tokens = uncached input + cache reads + cache writes + output`; hit rate = cache reads ÷ prompt tokens; reasoning tokens stay inside output and are never added twice:
  - **DSH**: matches the engine's own `tokenUsage` projection;
  - **Codex CLI**: computes monotonic deltas from `event_msg` (`payload.type = "token_count"`) `total_token_usage` (deduplicating repeated emissions, ignoring compaction context-only echoes, handling cumulative rollbacks and forked/subagent prefixes), splits `cached_input_tokens` out of `input_tokens`, and reads model names from `turn_context`;
  - **Antigravity CLI**: opens `conversations/*.db` strictly read-only via Node's built-in `node:sqlite` (WAL-safe, zero native deps), decodes Protobuf `ModelUsageStats` in `gen_metadata` (where `cache_read_tokens` is disjoint from uncached `input_tokens`, and `thinking` + `response` are already inside `output_tokens`), maps per-call timestamps from `steps.metadata` via `response_id` with deduplication, and tracks both `.db` and `.db-wal` stamps for incremental rescans;
- Retried/failed model calls count too (the engine counts them): the last usage sample of that `assistant/attempt` stream; a re-settlement of the same turn+step replaces the previous one, while a settlement after `llm/retry-started` is a new call; compaction summaries are not counted (the engine does not count them either);
- "This chat" counts the session itself; subagent calls count in the windows and the total;
- Fork/seed logs skip the inherited prefix (the `session/end-seed` marker), so nothing is counted twice; if the parent's own log is gone from this host, that prefix is not restored;
- Sessions are deduplicated by id: moving/copying `$DSH_HOME`, or one session appearing in two project directories, counts once;
- The scan never trusts `readdir`'s `d_type` (Android proot/FUSE can report a regular file as a symlink): types come from `stat` and links are followed, so proot environments count normally;
- Logs are parsed zstd-frame by zstd-frame as a stream: decompressed memory stays bounded (the compressed file itself is read whole) and huge single frames are decoded incrementally;
- A relay that omits cache counters shows a dash instead of a fake 0%; unreported reasoning shows a dash too;
- The first run scans existing sessions (~5–10 s, depending on log size), then only changed files are read; the cache in `$DSH_HOME/cache/dsh-go-token-usage/index.json` holds numbers, model names, local session-file paths and live calls not yet flushed to disk;
- Each session prefers its newest format generation, but when that one is empty, shorter than what was already counted, or unreadable, the more complete one is kept so history never drops to zero (the panel then says "N log(s) unreadable"); when both `.jsonl` and `.jsonl.zstd` exist for the same version the newer file wins; older generations are never double-counted, and uncompressed logs (`compression: none`) are read too;
- History read before a log disappeared stays counted and is flagged as missing from disk (the panel and Verify both say so); the cache is version 8, so an older build ignores it and rescans instead of double-counting; a host timezone change re-reads the logs into the right days;
- Verify re-counts every log and compares per session: `Verified · …` when it matches; cached history whose log is gone is named separately (`N log(s) gone`) instead of a fake diff; with no session log folder at all it reports `Verify skipped`; only a real unexplained amount shows `Diff … tokens`.

</details>

## Uninstall

```sh
dsh plugin --profile web remove dsh-go-token-usage
```

<details>
<summary>Development / releasing</summary>

```sh
npm test
node "$DSH_HOME/skills/dsh-go-plugin/kit/bin/check.mjs" "$PWD" --load
node scripts/release.mjs <version> --dry-run   # run every preflight check and print the plan; change nothing
node scripts/release.mjs <version>             # bump + tag + atomic push; Actions publishes to npm and creates the release
```

The release script refuses a dirty worktree (commit everything first) and preflights the repository root, the current branch (`main` by default, `--branch` to declare another), a strictly higher version (no downgrade, no leading zeros), a non-empty `## <version>` CHANGELOG section, local/remote tag collisions and a local branch that is behind or diverged from origin. Failures happen before anything is written and print a rollback hint; the push is atomic, so a failure never leaves a tag without its branch on the remote.

</details>

## License

MIT. The installer downloads `dsh-go-bridge` on demand from upstream `ccch1mneyyy/dsh-Go`; this repository does not redistribute it. That repository has been gone from GitHub since 2026-12-23, so the bridge now comes from `--bridge-from` (a bridge directory already on this machine) or `DSH_GO_BRIDGE_REPO` (a mirror), both still checked file by file against the pinned SHA-256.
