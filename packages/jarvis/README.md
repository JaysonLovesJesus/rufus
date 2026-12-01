# Rufus V4

Rufus helps with what you want by growing and measuring a tree of gaps. He also watches what's happening and decides whether to help. A new profile starts with an empty tree. See [how the tree works](../../README.md).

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

A model receives the relevant observation, the matching part of the tree, and up to three relevant past decisions or corrections. Browser-history observations contain origins. Set `--browser-details` for titles and paths, `--file-names` for basenames, or `--file-contents` for bounded excerpts from selected text files. Beeper observations contain activity metadata. Telegram observations can contain owner message text. Desktop observations depend on macOS permissions. Use foreground `run --screenshots` to include main-display captures. Images are temporary and excluded from the journal.

### Choose your AI

Rufus can use any of these. List more than one to try them in that order:

```sh
node packages/jarvis/src/cli.ts setup --provider codex-cli,claude-cli
```

| Provider | What it uses |
| --- | --- |
| `codex-cli` (default) | Your ChatGPT subscription, through Codex |
| `claude-cli` | Your Claude subscription, through Claude Code. Use `--claude-dir <directory>` to choose an account. |
| `codex`, `claude` or `gemini` | That company's API, with `JARVIS_<PROVIDER>_API_KEY` and an optional `JARVIS_<PROVIDER>_MODEL` |
| `command:/full/path` | Any program that reads a prompt from standard input and prints the JSON answer, including AI on your computer |

If one isn't working, Rufus tries the next and waits 10 minutes before going back to the first. Each provider he tries gets the same information. `claude-cli` and `command:` can't use screenshots. `fake` works offline for testing.

Background decisions and work on the tree have separate turns. Each waits at least three minutes between requests, including after a failure.

## Grow your tree

```sh
node packages/jarvis/src/cli.ts want "Learn Spanish so I can talk with my neighbor"
node packages/jarvis/src/cli.ts tree
```

Choose directions with `want`. To break one down yourself, add its ID at the end. You don't need to approve Rufus's branches. Change anything with `change <id> <want>` or `remove <id>`, or tell him on Telegram. Removing a branch also removes everything below it.

Rufus works on one branch every three minutes, starting near the top, until nothing needs work. The tree gets its own turn, so it keeps growing while you use your computer. He can add branches, choose a way to measure it and remove his own branches. He can't change yours. If you've already broken a branch down, he measures it and grows the ones below. If he knows how to measure one of his own branches but can't get the number yet, he waits for a real reading before growing below it. He can have up to 100 branches. Use `grow [times]` to work on the tree now. Each time makes one AI request.

Rufus can measure some things from:

- **Moments he's saved:** their time, app, title and URL. These are samples and don't show how long anything took.
- **Time on this Mac:** how long each app and website was in front. It doesn't count when the screen is locked or off, and it doesn't include your phone. It's saved in `time/`, without page titles or full addresses. The AI he uses sees the names of the top 30 apps and websites from the last week, and how long each was in front. `--no-desktop` turns this off.

AI writes the measurement code, which runs without access to files, the internet or other programs. It only gets the information above. It doesn't get your messages or location. This needs a version of Node that can block internet access, such as Node 26. Rufus measures everything he can about once a day. If he can't measure something himself, give him the number with `reading <id> <number>` or on Telegram. He only uses a goal number if it's in your words for that branch.

If a branch gets closer but the nearest measured one above it doesn't, Rufus looks at the one above again. He waits at least a week after last working on it.

`tree.json` shows the tree as it is now. `tree-history.jsonl` shows what happened. Rufus doesn't use gaps from older versions, but they stay in `history.jsonl`.

## Correct Rufus and review actions

- `history` shows decisions. `correct <id> <text>` records what Rufus misunderstood and includes the correction in future related calls.
- `teach <id> <doing> <matters> <jarvis>` saves an explicit owner-taught response. Rufus can reuse it on an exact recurrence without spending a model call. Learned responses are advisory. After 2 a.m. local time Rufus checks and replays eligible exact-match rules against recorded observations, then writes the verified declarations to `nightly-rules.ts`. `learn-now` runs that daily pass ahead of schedule.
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
