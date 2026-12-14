# dsh-soda-download-radar · download radar

**English** | [中文](README.zh.md)

> Start a download inside DSH and it follows along: **percentage · downloaded/total · speed**; split or multiple tasks merge into one overall progress; a sustained slow speed raises an alert with a mirror suggestion.

Plugin shape: a Host + Client bundle. Once installed in a profile, a progress pill appears on the right side of the session title bar.

## What the UI looks like

- **Top progress bar**: `↓ 42.3% · 1.2 GB/2.9 GB · 6.3 MB/s`; click it for the task list and two switches.
- **Session notices**: when a download starts, goes slow, or finishes, a line is posted into the current session (through `agent.inject` / `agent.followup`, not written to the session log).

The two modes toggle independently and can both be on. The switches live in the browser's `localStorage`; the session-notice switch is additionally synced to the Host.

## How it watches

It does not scan system processes and does not inject new event types:

1. Listens on `tools/pre-execute` and recognises download commands from `pwsh` / `bash` arguments: `curl`, `wget`, `aria2c`, `Invoke-WebRequest -OutFile`, `Start-BitsTransfer -Destination`, `yt-dlp`, `git clone`. An `Invoke-WebRequest` with no output file, or a `curl` without `-o`, does not count (that is reading an API, not downloading).
2. Runs a 1.5 s sampling loop: `fs.stat` the output file for bytes downloaded; send a `HEAD` to the URL (or `Range: bytes=0-0` and read `Content-Range`) for the total size; compute speed over a sliding window.
3. Several URLs and one `-o` in a single command → merged as "mirrors of the same file", counted once.
4. Below `slowMinKiBps` for `slowWindowSec` seconds → one alert (cooldown `slowCooldownSec`), with a mirror suggestion by domain (GitHub / npm / PyPI / HuggingFace / Node / Docker).
5. State and settings go through DSH's own same-origin webServer routes (`/dsh-download-radar/state`, `/dsh-download-radar/config`) instead of opening another port — the same approach as `dsh-startup-screen`.

## Install

```
dsh plugin --profile desktop add dsh-soda-download-radar
```

Before it was on npm, install from source on GitHub:

```
dsh plugin --profile desktop add github:Ambulr/dsh-soda-download-radar
```

Restart DSH once after installing (the Host half loads a new module). After that, editing `client.js` alone needs only a page refresh, no restart.

Uninstall: `dsh plugin --profile desktop remove dsh-soda-download-radar`.

## Self-test

```
node test.mjs
```

Three scenarios, all green: a normal download (16 MB @ ~5 MB/s), a slow download (1 MB @ ~100 KB/s, which fires the alert), and two mirror URLs merged. The test starts a local rate-limited HTTP server, really downloads with `curl.exe`, then checks `/state` and the injected notice text.

## Configuration

**Change it inside DSH**: Settings → Download radar (also reachable from the Config card on the plugin detail page). Nine fields, switches plus number inputs; saving takes effect immediately without a restart, and "Restore defaults" returns to the built-in values.

Settings are stored in `~/.dsh/dsh-download-radar.json`; `cordis.patch.yml` holds the baseline and the settings page overrides it.

The "top progress bar" switch is not part of the Host config — it is **a local preference of this browser on this machine** (`localStorage['dlr.show']`). It can be toggled from the pill and its popover, and from the top row of the settings page (added 2026-12-05: it used to exist only in the popover, so once switched off there was no way back in).

| Key | Default | Meaning |
|---|---|---|
| `enabled` | true | Master switch |
| `tickMs` | 1500 | Sampling interval (ms) |
| `slowMinKiBps` | 200 | Slow threshold, KB/s |
| `slowWindowSec` | 15 | Seconds below the threshold before it counts as slow |
| `slowCooldownSec` | 180 | Minimum gap between two alerts |
| `sessionNotices` | true | Master switch for session notices |
| `progressReportSec` | 0 | >0: post a progress line every N seconds |
| `onlyMainAgent` | true | Skip subagents |
| `keepDoneSec` | 25 | How long a finished task stays in the bar |

## Limits (written down so you don't over-expect)

- **Only downloads started through DSH**: IDM, browsers, Thunder and the like are not tracked.
- A `curl`/`wget` without `-o`, or `Invoke-WebRequest` without `-OutFile` → not a download task (content goes to stdout / memory).
- When the server sends no `Content-Length`, only the downloaded amount is reported; no percentage is invented.
- When the output argument points at a temp file (`.part`), that temp file is what gets measured; a bare directory (`aria2 -d dir`) cannot be measured.
- Background jobs (`run_in_background`): the command returning does not mean finished — it relies on "the file has not grown for 15 seconds", so a download that finished while the command still waits is reported 15 seconds late.
- **A background download that dies halfway (file not complete) is also marked finished**: the decision only looks at "the file stopped growing" and does not compare against the total size. On 2026-12-05 a Cloudflare speed-test endpoint cut off at 3.8/5 MB and was recorded as finished — if you see "finished" with an obviously short file, verify it yourself.
- A download that finishes within 1.5 s inside one tool call may be sampled too late for a speed reading; only the completion record remains.

## Pitfalls met

| Pitfall | Symptom | Fix |
|---|---|---|
| `Invoke-WebRequest` reading an API counted as a download | every `/state` poll produced a new "watching http://127.0.0.1/state" | commands without `-OutFile`/`-o` are not recognised |
| Background job reported finished too early | a `run_in_background` curl returns immediately while the file is still growing | record `toolEnded` and wait for the file to be static for 15 s |
| Multiple mirrors counted twice | `aria2c -o f url1 url2` makes two tasks read one file; progress doubles | merge into one entry, list mirrors under `mirrors` |
| The top progress bar got no data | the Client half of the bundle had no Host Remote channel | it first used a separate port (the ws approach from douyin-panel); 2026-12-05 changed to same-origin webServer routes, which removed both the port conflict and CORS |
| After a version bump + restart the plugin vanished, routes 404, no settings | `package.json` had been rewritten by PowerShell `Set-Content -Encoding UTF8`, producing UTF-8 with BOM; the loader's `JSON.parse` threw and the whole package was skipped silently | **never edit `package.json` with PowerShell** (PS 5.1 adds a BOM). Use the write tool or Node, then verify with `node -e "JSON.parse(fs.readFileSync(...))"` |
| Settings "Save" was white on white and the toggles did not look native | inside the settings panel `--dsw-alias-brand-primary` is light, so filled buttons became unreadable; home-made sliders did not match the host | buttons became outlined (`label-primary` border + bold), toggles became the host's own checkboxes (`accent-color: var(--dsw-alias-label-primary)`) |

## Verification status

- 2026-12-05: Host end-to-end tests all green (`node test.mjs`); installed into the profile with `application: applied`.
- After the 2026-12-05 restart, **three real downloads were measured**:
  - 20 MB @ 1 MB/s: progress 20% → 41.9% → 63.7% → 100%, speed 0.9 MB/s, start and finish notices both arrived;
  - 20 MB @ 500 KB/s: the top pill rendered (`↓ 26.6% · 5.3 MB/20.0 MB · 500 KB/s`), positioned last in the title-bar row;
  - 3 MB @ 100 KB/s: the slow alert fired at 15 s (`54.2% · 1.6 MB/3.0 MB · 97.3 KB/s` plus a channel suggestion), finish stats `33s · avg 93.1 KB/s`.
- Not verified: the version of `client.js` where the finished pill persists for `keepDoneSec` has not been looked at in the page yet (a small change; a refresh applies it).
- 2026-12-05 v1.1.0: configuration moved into the DSH settings page (Settings → Download radar / the Config card on the plugin detail page). The routes' GET / POST / reset and writing `~/.dsh/dsh-download-radar.json` were exercised with probes; **the form rendering in the page remains to be looked at after a restart**.
- 2026-12-05 v1.1.1 / v1.1.2: the settings page was verified — save and restore-default both land correctly in `~/.dsh/dsh-download-radar.json`, and a threshold change applies immediately; toggles are the host's own checkboxes; the "top progress bar" switch was added to the settings page (it used to exist only in the pill popover, so once off there was no way back). Measured with 12 MB @ ~100 KB/s, the pill was visible throughout.
- 2026-12-08 v1.2.0: downloads hidden inside a script are now recognised too (`& dl.ps1` → the script body is read and parsed) — `node test.mjs` passes four scenarios, including the new "download inside a script (variable output path · several output files)". **Host changes need a DSH restart to load**; directory mode also counts unrelated files sitting in the same folder, so give parallel chunked downloads their own folder.
- 2026-12-08 v1.2.1: `-o NUL` / `-o /dev/null` are discard sinks, not downloads 鈥?they used to create a phantom task with a pill stuck at 0% (found while running `curl -o NUL` connectivity tests); `node test.mjs` passes five scenarios, including the new "discard sink does not create a task".

## Other projects by the author

- [dsh-soda-todo-nag](https://github.com/Ambulr/dsh-soda-todo-nag) — a todo-discipline guard for DSH: injects a reminder after a tool result when the model drifts off its todo list
- [dsh-soda-authoring](https://github.com/Ambulr/dsh-soda-authoring) — a handbook for writing DSH skills and plugins
- [soda-persona-seed](https://github.com/Ambulr/soda-persona-seed) — a base persona + starter memory for DSH
- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) — a de-identified memory framework

## License

MIT.
