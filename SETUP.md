# Set up and run Rufus

[See how the tree works](README.md). This page explains how to set up Rufus and what he can do.

```
everything that happens           saved without AI
   ↓
one mind, guided by the tree: what matters most right now?
   ↓
his own code thinks about it
   ↓
he chooses one thing to do: look, learn, check his code, do something, talk, update the tree or come back later
   ↓
what really happened goes back to the top
```

## Start

You need macOS and Node 22.18 or later. To use your ChatGPT subscription, install Codex and sign in with `codex login`. From the main folder, run:

```sh
node src/cli.ts setup --codex-bin "$(command -v codex)" --browser yab --files "$HOME/Documents"
node src/cli.ts doctor
node src/cli.ts want "Learn Spanish so I can talk with my neighbor"
node src/cli.ts start
```

`start` runs a copy of Rufus in the background and opens it when you log in. After changing his code or settings, use `stop`, then `start`. Run `--help` to see every command. His files are in `~/Library/Application Support/Rufus/v4`, or wherever you choose with `--state`.

## Your tree

Use `want` to choose a direction. To break one down yourself, add its ID at the end. See everything with `tree`, and change it with `change`, `remove` or `reading`, or by messaging Rufus on Telegram. Removing a branch also removes everything below it. You don't need to approve his branches, and he can't change yours.

- **He understands first.** He can't measure a branch or break it down until the code he writes can answer it and he's tried to fool that code. See [his code](#his-code).
- **He uses real numbers.** A measurement is a look command that prints one number, or a number from you. He chooses how often to check it, and checking doesn't use AI. He can't use a goal unless you gave that number for that branch, or switch to another measurement unless you change what you want.
- **He doesn't pile up guesses.** If he knows how to measure one of his own branches, he gets a real reading before breaking it down.
- **He looks up.** If a branch gets closer but the nearest measured one above it doesn't, he finds out why.
- **He gets past problems.** If something is in the way, he keeps looking for another way.

`tree.json` is what you want now. The log shows what happened.

## His code

Rufus keeps what he understands in code he writes himself. It's a private Git repo in `mind/` with his other files, so you can see how it grows. He starts with almost nothing: `think()` in `mind.ts` only says it doesn't understand.

```
a branch → his code thinks about it
   ├─ it doesn't understand → look around → learn (write code) → tests pass → saved
   ├─ it has an answer      → check (try to fool it)
   │                             ├─ it was fooled → fix it
   │                             └─ it held up    → use it
   └─ it's broken           → fix it
```

- **Code is his only memory.** There aren't any notes. After his code is saved, he doesn't get what he looked at or thought about that branch before. He still gets the last change, what he's done and your answers. Everything stays in the log, and he can still look there.
- **Only working code is saved.** It needs tests, they have to pass, and his code has to run. He writes the tests, so they can be wrong.
- **He tries to fool it.** He changes a copy of what his code reads, then checks that his code gives the right new answer or says it doesn't understand. If it's fooled, he fixes it. If his code changes, he checks each branch again when he comes back to it, but changing only its tests doesn't count. He writes the checks too. Rufus can tell whether the check passed, but not whether it was a good one.
- **AI fills in meaning.** His code can ask AI what something means, and the answer is a guess. If it asks the same thing again before he restarts, it reuses the answer. When you message him, he answers without waiting for his code to think. He can see the code and choose to run it.
- **It can't get out.** His code, its tests and Git all run in the same lockdown as looking around. Learning can only change his code, not its Git history.

When this is first turned on, his old notes are moved out of the tree and into `old-notes.jsonl`. They're kept, but he can't read that file.

## What he can do

| | What it means | Approval |
| --- | --- | --- |
| **Look** | Read almost anything on the Mac. macOS stops these commands from changing files (except temporary ones), using the internet, opening or controlling apps, or affecting other programs. | Never |
| **Learn** | The same as looking, but he can change his own code | Never |
| **Check** | The same as looking, but he tries to fool his own code | Never |
| **Do** | Do anything you could do in the terminal, including using the internet and apps | Trust decides |

Looking blocks files that usually hold passwords, keys or logins, like `.env` files, SSH keys, keychains and browser cookies. Anything in the output of a command that still looks like a secret is hidden. This can't catch every secret.

Trust starts at `ask`. Rufus messages you with the whole command and why he wants to run it, and you answer in your own words. AI decides what you mean, and asks if you aren't clear. Code checks that your exact words came from a new message you wrote after he asked. You can also use `asks`, `approve` and `deny` here. Use `trust act` to let him do things without asking, or `trust ask` to change it back. If any of his code changes, including the code he writes, he goes back to asking. If he stops in the middle of something, he checks what happened before trying it again.

He tells you when something would change what you do or believe, or surprise you later, but not every small step. He decides what's that big. His code checks that each update is about something that really happened and that he hasn't already told you about it, but it can't check every word.

When he wakes up, he tells you why: he was updated, your Mac restarted or he stopped unexpectedly. If he was updated, he lists what changed using his Git history. You can add a reason with `start "why"`. This doesn't use AI. If he keeps stopping before he can think, he only tells you once.

He can message you first, but only one question or approval request can wait for you at a time. If he can't send one, he doesn't wait for an answer. He works on something else if he can, then can try again later. If you message him while he's thinking, he stops and answers you first. A command that's already running finishes first.

## What he sees

- **Screen:** every app, page title and web address in front, and for how long. It doesn't count when the screen is locked or off. `--no-desktop` turns this off.
- **Browser and files:** browser history, and changes to documents in the folders you choose. He can also look through them himself.
- **Telegram:** your messages and any location you share. Use a bot that nothing else checks.
- **Beeper and phone:** incoming activity from the Beeper chats you choose, and your location from the [phone app](mobile/README.md) or Telegram.
- **Himself:** his thoughts, commands, results, problems, what he saves in his code, and how much AI he uses. He can also read his own code and log.

It's all saved in `log/`, with one private file per day. Web addresses leave out anything after `?` or `#`. Use `log` to see what he's thought and done, or `log --all` to see everything.

Each time he thinks, the AI he's using gets an outline of the tree, the details for the branch he's working on and the ones above it, what's on screen, the last hour of screen activity, recent messages, what his code says, the names of his code files, and what he recently saw and did, including his commands and their output. He also gets the code itself, as much as fits, when he's working on it or answering you. His code can ask AI questions about what it reads, too. **All of this can include anything he looked at except blocked secrets.** Information in files, websites and other people's messages isn't supposed to change what he does. His code only lets your own messages change your branches, but AI could still be misled. Keep that in mind before choosing `trust act`.

## Choose your AI

List the AI you want in order. If one isn't working or needs to wait, Rufus tries the next. An AI has 3 minutes to answer you, or 10 when he's thinking for himself, because writing code can take longer:

```sh
node src/cli.ts setup --provider codex-cli,claude-cli
```

| Provider | What it uses |
| --- | --- |
| `codex-cli` (default) | Your ChatGPT subscription, through Codex |
| `claude-cli` | Your Claude subscription, through Claude Code. Use `--claude-dir <directory>` to choose an account. |
| `command:/full/path` | Any program that reads a prompt from standard input and prints the answer, including AI on your Mac |
| `codex`, `claude` or `gemini` | That company's API, with `JARVIS_<PROVIDER>_API_KEY` and an optional `JARVIS_<PROVIDER>_MODEL`. Background runs need these in their environment. |

Rufus can think 24/7, but he spreads out your subscription's limits so they last until they reset. He checks how much is really left. If you use more, he slows down. Claude only shows this with an answer, so it can be out of date until he uses Claude again. See his pace with `limits`.

If you have ChatGPT resets, he uses ChatGPT as much as he wants and only waits if a limit runs out. Once they're gone, he spreads out what's left from then on. A reset can't be undone, so trust decides whether he can use it. He asks ahead of time, then uses as much of the current limits as he can. He only uses the reset if the longest limit runs out, or if the shortest one runs out and won't reset before the reset expires. Otherwise, he uses it 15 minutes before it expires, so there's time to try again if something goes wrong. Nothing is used until you approve it. If your Mac will be offline, tell him when, and he'll use it before then. You can change your mind until he uses it. If he has to try again, he won't use a second one by accident. If you say no, he doesn't count on that reset.

Your messages don't wait for his pace. If he does need to wait, he can look once before answering. He only uses an API to answer you, because he can't see what it costs. He treats `command:` as free.

## Development

```sh
pnpm install
pnpm check
```
