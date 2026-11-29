# Rufus

A personal AI assistant that runs quietly on your Mac, watches the channels that matter to you, handles routine work on its own, and only interrupts you when you're actually needed.

---

## What Rufus does

Most AI assistants sit idle until you open a chat box and paste context in. Rufus runs in the background as a daemon on your machine:

- **Watches your world.** Reads incoming Telegram messages (including voice notes), Beeper chats, Gmail, Calendar, browser activity, and local repos.
- **Ignores noise.** A fast local filter runs on your Mac and drops routine chatter in milliseconds, so the main AI model only wakes up when something actually matters.
- **Tracks real goals.** Everything Rufus does is tied to an open goal — something you want done that isn't done yet. When he finishes a turn, he schedules his next check and goes back to sleep.
- **Asks before risky moves.** Every tool has a trust level (do quietly, do and report, or draft and ask first). Anything risky waits for your yes.
- **Shows his receipts.** Every action runs real code and logs what actually happened, so Rufus can't claim he sent an email or updated a file when he didn't.

---

## How it works

```text
Senses (Messages, Email, Calendar, Repos)
   ↓
Bouncer (filters noise locally in milliseconds)
   ↓
Decide (wakes up, picks one move at a time, reads real tool results)
   ↓
Tools & Trust Gate (runs safe tools, holds risky ones for your yes)
   ↓
Sleep (schedules next check and turns off)
```

- **Tools live as small self-tested folders** (`tools/<id>/` with `tool.json`, `run.mjs`, and `test.mjs`). Rufus can even write and test new tools for himself, subject to your approval.
- **Talking to you is a separate step.** When Rufus messages you, a dedicated speaker step turns his intent and tool receipts into a short, human message in your preferred tone (`VOICE.md`).
- **Everything stays on your machine.** Your workspace (`~/.rufus-v2` by default) stores goals, scheduled checks, approvals, memory, and full wake logs as plain local files.

For the full technical design, see [`docs/OUTLINE.md`](docs/OUTLINE.md).

---

## Live dashboard

Run the local dashboard to see what Rufus is doing without digging through logs:

```bash
pnpm rufus dashboard --open
```

It runs on `http://127.0.0.1:4747` (local machine only) and lets you:

- Trace any wake on the timeline right onto the system flow diagram.
- Inspect every turn of a wake — including the exact intent sent to the speaker vs. the message actually sent to you.
- Review and approve or dismiss pending goals and actions.
- Check sense health, recent Bouncer decisions, upcoming scheduled checks, and 24-hour model spend.

---

## Getting started

Requires **Node.js 20+**, `pnpm`, and the [Claude CLI](https://docs.anthropic.com/en/docs/claude-code) (or another configured model provider).

```bash
git clone https://github.com/JaysonLovesJesus/rufus.git
cd rufus
pnpm install

# Create your local workspace (~/.rufus-v2)
pnpm rufus init

# Try a single wake from your terminal
pnpm rufus wake "What is on my schedule today?"

# Run continuously in the background
# (Connects to Telegram when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set)
pnpm rufus start
```

---

## Useful commands

| Command | What it does |
| --- | --- |
| `pnpm rufus start` | Run Rufus continuously |
| `pnpm rufus start --shadow` | Dry-run mode — logs decisions without sending messages |
| `pnpm rufus wake "<message>"` | Trigger one wake manually from the terminal |
| `pnpm rufus dashboard --open` | Open the local web dashboard (`127.0.0.1:4747`) |
| `pnpm rufus stats` | Print recent wake, tool, and speed metrics |
| `pnpm rufus tools` | List loaded tools and their status |
| `pnpm rufus promote` | Verify a commit, restart the daemon on it, and roll back if `/health` fails |
| `pnpm check` | Run typecheck, unit tests, and outline verification |
| `pnpm rufus help` | Show all CLI commands |

---

## Optional: faster local bouncer (SetFit)

Out of the box, Rufus uses a zero-dependency local classifier. If you want the faster neural bouncer (~10 ms per event on Apple Silicon) trained from your own approvals and skips:

```bash
uv venv --python 3.12 ~/.rufus-v2/setfit-venv
uv pip install --python ~/.rufus-v2/setfit-venv/bin/python setfit scikit-learn

pnpm rufus bouncer train
pnpm rufus bouncer test "Production deploy failed on main"
```

---

## License

MIT
