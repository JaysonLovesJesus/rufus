# Rufus V4

Rufus watches what’s happening, identifies a relevant open gap, and decides whether to help. A new profile begins with one gap, “Find out how I can help the owner.” It builds context from that owner’s connected sources, gap evidence, and corrections.

## Start a new profile

Use Node 22.18 or later. For a model backed by your ChatGPT subscription, install the Codex CLI and sign in with `codex login`. From the repository root, run the following commands.

```sh
node packages/jarvis/src/cli.ts setup --codex-bin "$(command -v codex)" --browser yab --files "$HOME/Documents"
node packages/jarvis/src/cli.ts doctor
node packages/jarvis/src/cli.ts start
node packages/jarvis/src/cli.ts status
```

On macOS, `start` installs a copy of the current runtime as a login service and starts it immediately. Use `stop` and `start` after updating the code or the profile configuration. `stop` stops the service and removes its login entry. Use `run` for a foreground session and `--state <directory>` for a separate profile. The default profile lives at `~/Library/Application Support/Rufus/v4`. Service logs omit observation contents. The private decision journal contains the context that was used and can be viewed with `history`.

`setup` accepts the following connections.

| Option | What Rufus receives |
| --- | --- |
| `--browser yab` or `--browser ardia` | Recent activity from that browser. Both options can be supplied together. |
| `--files <directory>` | Changes to direct document files in the selected directory. Rufus sees document types and keeps a cursor. |
| `--telegram-settings <path>` | Messages from the configured bot owner’s private chat. The settings file holds `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_CHAT`. Use a dedicated bot with no competing poller or webhook. |
| `--beeper-token-file <path> --beeper-chat <id>` | Incoming activity from the selected Beeper chat. Repeat `--beeper-chat` for additional chats or use `--beeper-recent <count>` to select up to eight recent chats at setup. Enable the local API in Beeper’s Developer settings and store the approved access token in a private file. |
| `--no-desktop` | Turns off the foreground app and window sense. |

A model receives the relevant observation, a matching gap branch, and up to three relevant past decisions or corrections. Browser-history observations contain origins. Set `--browser-details` for titles and paths, `--file-names` for basenames, or `--file-contents` for bounded excerpts from selected text files. Beeper observations contain activity metadata. Telegram observations can contain owner message text. Desktop observations depend on macOS permissions. Use foreground `run --screenshots` to include main-display captures. Images are temporary and excluded from the journal.

The setup default is `codex-cli`, which uses the local Codex login. The `codex`, `claude`, and `gemini` providers use the respective API with `JARVIS_<PROVIDER>_API_KEY` and optional `JARVIS_<PROVIDER>_MODEL`. The `fake` provider runs offline. Model requests are spaced by at least three minutes per profile and failures are retried at that cadence in the login service.

## Correct Rufus and review actions

- `history` shows decisions. `correct <id> <text>` records what Rufus misunderstood and includes the correction in future related calls.
- `teach <id> <doing> <matters> <jarvis>` saves an explicit owner-taught response. Rufus can reuse it on an exact recurrence without spending a model call. Learned responses are advisory. After 2 a.m. local time Rufus checks and replays eligible exact-match rules against recorded observations, then writes the verified declarations to `nightly-rules.ts`. `learn-now` runs that daily pass ahead of schedule.
- `gaps`, `add-gap <parent> <want> <now> <evidence>`, `close-gap <id> <evidence>`, and `prune-gap <id> <evidence>` maintain the tree. Rufus also records explicit owner goals and can close or prune existing leaves from evidence in your direct Telegram messages.
- `trust <capability> <suggest|ask|act>` controls whether Rufus proposes, awaits approval, or executes. Fresh profiles start at `suggest`. Grants expire when the behavior code changes.
- `actions` lists proposals and outcomes. Use `approve <id>` or `dismiss <id>` for a pending action. An execution interrupted after it was claimed stays recorded as running for review.
- Send ordinary messages in the Telegram bot’s private chat to talk to Rufus. Replies use a separate model allowance from background observations and include up to six recent exchanges.

- From the configured Telegram owner chat, use `/status`, `/actions`, `/correct <id> <text>`, `/approve <id>`, or `/deny <id>`.

Ask Rufus how he works and he can use excerpts of his installed source, with filenames.

Supported actions are a background HTTPS tab in Yab or Ardia, activation of a Mac app by bundle identifier, and a local notification. To exercise the hands manually, use `act <capability> <argument>` and add `--approve` when its trust level is `ask`.

## Background investigations

Use `investigate <project-directory> <bug-report> <project-relative-file...>` to queue a task from selected source files. The login service prepares a private proposal with the configured model. Check `jobs` for its proposal ID and use `proposal <id>` to read it. The investigation worker leaves project files untouched.

## Phone location

Share a location or start live location sharing in your private Telegram bot chat. Rufus can use the latest shared coordinates when asked. Location edits update the last reading without sending a reply on every update. For a standalone Android experience, use the installable [Jarvis Location web app](mobile/README.md).

## Offline replay

```sh
demo=$(mktemp -d)
printf '%s\n' '{"app":"Editor","title":"Browser replay"}' > "$demo/observation.json"
node packages/jarvis/src/cli.ts --state "$demo" replay "$demo/observation.json"
```

For external devices, `run --intake-port 8874` enables an authenticated loopback input. Set `JARVIS_INTAKE_TOKEN` to a random token and POST a JSON observation with `app`, `title`, and optionally `url` to `/observation` with Bearer authentication.

## Development

```sh
pnpm exec tsc -p packages/jarvis/tsconfig.json
pnpm exec vitest run packages/jarvis
```

Nightly learning writes a bounded TypeScript rule declaration and reads it as data. The core runtime files are fixed for each installed release. The Android client is a web app.
