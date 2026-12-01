# Rufus

This is the one guide for every AI that works on Rufus. Read it before you start. If `~/.agents/rufus.md` exists, read that too: it has the owner's goals and examples, and **nothing from it may go in this repo**.

When the vision, a decision or what's built changes, update this file. Put anything personal in the private file. Don't keep separate project notes in your own memory. If other notes disagree with these two files, these files win. If this file and the code disagree about what's built, check the code and fix this file.

## The vision

Read the [README](README.md) first. It explains how Rufus works and why.

Rufus is JARVIS: one mind that's with the owner everywhere (computer, phone, location, home). He isn't a notification system. He sees what's going on, works out what the owner is trying to do, and helps. He also handles things in the background, so the owner can trust that they're taken care of.

- **Start with why.** Every branch of the tree is there to help the one above it. The owner decides what going well means, and reality shows what helps. Rufus shapes the top branches with the owner, then grows the rest himself.
- **Measure what matters.** A gap is the distance between what the owner wants and what's real. It isn't a task. If he can't measure it, finding a way is the first gap.
- **Keep getting closer.** Try something, see what changed, and use what he learned. An idea is a guess until something besides AI backs it up. A command that ran isn't proof that it helped, and no response isn't proof that he was right.
- **Understanding becomes code.** The tree shows what matters. AI handles what he doesn't understand yet, and his code holds what he does. He writes it, makes predictions that could be wrong, checks them against reality and fixes what's wrong. He reuses what works, so what's true now helps him next time. The code is there to help the tree, so he can change or replace any of it. More notes or code isn't proof that he understands more.
- **Always look up.** If a gap closes but the one above it doesn't get closer, find out why.
- **Find a way to do both.** When gaps compete, try to meet both. If that's impossible, rethink the tree with the owner.
- **Keep it current.** The tree shows what the owner wants now. History shows what happened.
- **One way in.** Messages, time passing, restarts and the results of his own actions all come in the same way. When nothing needs attention, he works on the biggest gap he can. If something new comes in, he quickly checks whether it matters more.
- **One trust system.** Trust decides whether he suggests, asks or acts. He earns it, and loses it when the code underneath that ability changes. Don't add separate rules or schedules for each behavior.
- **He says "I don't know"** instead of making things up, and looks for the answer when he can.
- **He improves himself.** When he has a defect, also ask why he didn't find and fix it himself.
- **Less technology, more life.** Rufus is the computer, and devices are just how he sees, hears, speaks and shows things. Someday, the owner shouldn't need apps, a phone, a keyboard, a mouse or a touchscreen. Voice comes first when it fits. If seeing something would help, he makes a screen for it, then it goes away. When other people are around, he stays out of the way unless the owner brings him in. Then they can all work on the same thing together, and the owner's private life stays private. This is a long-term direction, not a list of devices to build.

To judge a choice, ask what JARVIS would do, then check with the owner. The owner's answer wins. Examples show the direction. Don't turn each one into a feature.

## What's real today

Rufus is one app, not a monorepo. His code is in `src`: TypeScript that Node runs directly. The phone page is in `mobile`, and [SETUP.md](SETUP.md) covers setup and commands. Anything else you find about `.rf`, `packages/jarvis`, `packages/lang`, `packages/bot`, `packages/llm`, `packages/rufus`, or v1–v3 is old. Don't build on it or bring it back.

**Working:** one mind, in `mind.ts`. Everything that happens goes into one log without using AI: the screen, browser, files, messages, AI use, and what he thinks and does. First, his own code thinks about the branch he's working on. Then he uses the tree to choose one thing to do next: look, learn, check his code, do something, talk, update the tree or come back later. The result goes back into the log. If the owner is waiting, he answers them without waiting for his code. He can look at almost anything on the Mac except secrets, and macOS stops those commands from changing anything. Trust decides whether he asks before doing anything else. **His code is his only memory** (`code.ts`). There aren't any notes. He writes it in his own Git repo, `mind/`, where he keeps the rest of his files. He can only change it through `learn`, and it's only saved if its tests pass and it runs. After that, he doesn't get what he looked at or thought about that branch before. Then `check` tries to fool it by changing a copy of what it reads. He can't measure a branch or break it down until his code answers it and holds up, and he checks it again if the code changes. Anything he can control, including Git, has to run in the lockdown. He tells the owner when something big happens, and why he woke up after a restart. He answers the owner first, can use any AI, and spreads out real subscription limits instead of using a timer. While the owner has a ChatGPT reset, he uses as much ChatGPT as he wants. Trust decides whether he can use the reset itself.

**Not there yet:**
1. He can try things and measure what happens, but that hasn't been shown to close a real gap yet.
2. He can't see how the phone is used, only the location the owner shares.
3. There's only one trust level for everything he does. He doesn't earn it yet, so the owner has to choose it.
4. **His code can still be wrong.** He writes it, its tests and the checks that try to fool it. Nothing can tell whether a check was good, or whether his code is really a note. In trials with real AI, he replaced notes about an app with code that ran the app on made-up people, but he also drew two wrong conclusions that his own tests agreed with. Those trials ran on a copy, with an earlier version that kept working on one thing until he said he was done. With `learn` and `check` in the one mind, real AI has fooled his code, fixed it and saved the fix on its own. In a review, code he wrote earlier for another app still made the same kind of mistake, where something is in the code but isn't used. He hasn't been shown to use a fix from one place somewhere else. Understanding how an app works doesn't show what people really do. If only what his code reads changes, he only notices if his code does or he checks it again. He could still choose a measurement that doesn't show what matters. The code he writes counts toward trust, so `act` goes back to `ask` whenever he changes it. The owner hasn't decided whether it should. They also didn't choose the time limits: 10 minutes for AI when he's thinking for himself, and 5 minutes for his code, its tests, and each learn or check command.
5. He tells the owner what would change what they do or believe, or surprise them later. He decides what fits, and doesn't have a lasting way to learn what they want to know. We're still working out the best way to tell them. Only one question or approval request can wait for the owner at a time. The owner didn't choose this. If one can't be sent, he doesn't wait for an answer to it. The owner answers requests in their own words. Code checks that the words are from a new message they wrote, but AI decides what they mean. The owner also didn't choose the 15-minute last chance to use a reset. He doesn't know when he's being ignored or when to push harder.
6. Web addresses leave out anything after `?` or `#`, so some pages can look the same.
7. He can't see what an API costs, so he only uses one to answer the owner.
8. He can read his code but not change it without trust. He doesn't check for his own defects unless it helps the tree.

**Next:** watch whether his code really grows, gets reused and helps close a gap. Fix what gets in the way.

## How to work with the owner

- **Ask before adding** a feature, keyword, setting, target, safeguard or anything else they haven't agreed to. Explain it in plain words first. Never make up limits or numbers.
- **It's Rufus's computer.** He sees everything by default, and a problem is something to get past. Rebuilding is usually better than adding to something old.
- **Stay on the one thing being discussed.** Don't pile on ideas, and don't turn the vision into a small feature.
- **Don't defend old work.** If something isn't needed, say so.
- **For changes to his mind, show a small draft** with a real example you've run. Get a yes before it goes into Rufus.
- **Keep replies short and plain.** Lead with the answer. Explain jargon, or don't use it.
- **When you explain code, show the real code next to the explanation.** Say what it does, when it runs, and what it doesn't do. Separate what the code shows from what you're guessing. When you can, run the code to check.
- **Be honest about results.** Say what you tested, what was fake, and what you didn't check. Never say something works because it should.
- **Save usage.** Agree on paid tests first. Use fake AI answers when they're enough.
- **Never delete the owner's data or old work** until they've approved the exact list.

## Rules for this repo

- **It's public.** Never commit real names, messages, places, home folder paths, keys, or anything from the private file. Use made-up names like Sam or Alex. Check what's staged, including new files, before every commit.
- Commit as `Rufus Contributors <noreply@rufus.invalid>`.
- Work on `v4`. Don't make more branches or copies of the project unless the owner asks, and remove yours when you're done.
- The running Rufus is an installed copy. Changing this code doesn't change him until he's stopped and started, so ask before you do that. Commit first, because he tells the owner what changed using the first line of each commit. Write it so they'd understand it, and use `start "why"` to give the reason.

## Checks

The right way should be the only way forward. When a check stops you, fix what it found and keep going. Don't look for a way around it, and don't weaken or remove a check unless the owner says so. Only add checks an AI can fix by itself, so the owner never has to approve each one. **Passing these checks isn't proof that the work is good.**

Ratchet checks what AIs do. Each `rule` block here checks the instruction above it. Ratchet's own rules are in `.ratchet/checks.yaml`, and they cover these instructions:

- Never skip or turn off Git's checks, and never force-push.
- Always use pnpm, and let it update the lockfile.
- Never skip tests, turn off type or lint checks, or replace whole modules with fakes (`vi.mock`). Fix the real problem.

Start with Ratchet's suggested rules. If one causes a real problem, show the owner the evidence before leaving it out. `check-before-done` replaces `tests-fresh`, which doesn't count `pnpm check`.

After changing a rule, run `ratchet test`, then `ratchet sync` for each AI (`--harness claude`, `codex` and `antigravity`).

### Check code changes

After your last code change, run `pnpm check`. It must pass before you say you're done.

```rule
id: check-before-done
when: finish
level: enforce
require: pnpm check
after: **/*.ts, **/*.tsx, **/*.js, **/*.jsx, **/*.mjs, **/*.cjs
say: Run `pnpm check` after your last change, and fix anything that fails.
ok: edit src/mind.ts -> run pnpm check -> stop
bad: edit src/mind.ts -> stop
bad: run pnpm check -> edit src/mind.ts -> stop
```

### Push when the quality checks pass

You don't need to ask the owner. Push with `git push origin v4 v4:main`. Before anything is pushed, `.githooks/pre-push` runs `pnpm check` on it and looks for home folder paths, keys and the wrong author. It can't find names, messages or places, so check for those yourself. In a new clone, the owner turns it on once with `git config core.hooksPath .githooks`.

### Never skip the push check

Never skip or turn off the push check. Fix what it finds, then push normally.

```rule
id: never-skip-push-check
when: run
level: enforce
pattern: \bgit\b.*\bpush\b.*\s--no-verify\b|\bgit\b.*core\.hooksPath
say: Don't skip the push check. Push normally, and fix anything it finds.
fix: git push origin v4 v4:main
ok: git push origin v4 v4:main
ok: git commit -m "explain --no-verify"
bad: git push --no-verify origin v4
bad: git -c core.hooksPath=/dev/null push
bad: git config core.hooksPath /dev/null
```
