# Rufus

This is the one guide for every AI that works on Rufus. Read it before you start. If `~/.agents/rufus.md` exists, read that too: it has the owner's goals and examples, and **nothing from it may go in this repo**.

When the vision, a decision or what's built changes, update this file. Put anything personal in the private file. Don't keep separate project notes in your own memory. If other notes disagree with these two files, these files win. If this file and the code disagree about what's built, check the code and fix this file.

## The vision

Read the [README](README.md) first. It explains how Rufus works and why.

Rufus is JARVIS: one mind that's with the owner everywhere (computer, phone, location, home). He isn't a notification system. He sees what's going on, works out what the owner is trying to do, and helps. He also handles things in the background, so the owner can trust that they're taken care of.

- **Start with why.** Every branch of the tree is there to help the one above it. The owner decides what going well means, and reality shows what helps. Rufus shapes the top branches with the owner, then grows the rest himself.
- **Measure what matters.** A gap is the distance between what the owner wants and what's real. It isn't a task. If he can't measure it, finding a way is the first gap.
- **Keep getting closer.** Try something, see what changed, and use what he learned. An idea is a guess until something besides AI backs it up. A command that ran isn't proof that it helped, and no response isn't proof that he was right. Code is just one way to close a gap.
- **Always look up.** If a gap closes but the one above it doesn't get closer, find out why.
- **Find a way to do both.** When gaps compete, try to meet both. If that's impossible, rethink the tree with the owner.
- **Keep it current.** The tree shows what the owner wants now. History shows what happened.
- **One way in.** Messages, time passing, restarts and the results of his own actions all come in the same way. When nothing needs attention, he works on the biggest gap he can. If something new comes in, he quickly checks whether it matters more.
- **One trust system.** Trust decides whether he suggests, asks or acts. He earns it, and loses it when the code underneath that ability changes. Don't add separate rules or schedules for each behavior.
- **He says "I don't know"** instead of making things up, and looks for the answer when he can.
- **He improves himself.** When he has a defect, also ask why he didn't find and fix it himself.

To judge a choice, ask what JARVIS would do, then check with the owner. The owner's answer wins. Examples show the direction. Don't turn each one into a feature.

## What's real today

Everything current is in `packages/jarvis`: TypeScript that Node runs directly. Its [README](packages/jarvis/README.md) covers setup and commands. Anything else you find about `.rf`, `packages/lang`, `packages/bot`, `packages/llm`, `packages/rufus`, or v1–v3 is old. Don't build on it or bring it back.

**Working:** using any AI provider and switching if one fails; tracking how long apps and websites are in front on the Mac; watching the front app, browser activity, files, Telegram and shared location; asking a model for a decision; a tree he keeps growing, measures, and checks to see if branches help the ones above (the owner can change it any time); saved decisions and corrections; four actions behind trust (open a tab in Yab or Ardia, switch to an app, show a notification); bug investigations the owner queues, which only write a proposal; and answering questions about his own code.

**Not there yet:**
1. He doesn't learn from what his actions cause. He only knows whether a command ran.
2. He grows and measures the tree, but he doesn't try things to close gaps yet. He also doesn't get the access he needs or ask for missing readings.
3. He can only measure time in front on the Mac (not the phone) and what's in the moments he saved, which are only samples. He can't get numbers from other apps or services himself, so the owner has to give him those.
4. By default, different pages on the same site can look the same to him, so a saved answer can apply to the wrong page.
5. Trust resets for every action when any file in a fixed list changes, but not when other code it depends on changes, such as `codex-model.ts` or `command-model.ts`.
6. When asked about himself, he picks files by keywords and can miss the right ones, or see none. He should see the code he needs, or say he can't see it.
7. He waits three minutes between background decisions, and between work on the tree. The owner didn't choose that number. He can run all the time as long as he doesn't use too many credits, but he can't tell how many he's using or whether it's worth it.
8. What he learns is saved answers for exact matches, so it doesn't help in new situations.

**Next:** get real readings from the owner's phone, apps and services without giving them more to do. Then try things to close gaps.

## How to work with the owner

- **Ask before adding** a feature, keyword, setting, target, safeguard or anything else they haven't agreed to. Explain it in plain words first.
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
- The running Rufus is an installed copy. Changing this code doesn't change him until he's stopped and started, so ask before you do that.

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
ok: edit packages/jarvis/src/mind.ts -> run pnpm check -> stop
bad: edit packages/jarvis/src/mind.ts -> stop
bad: run pnpm check -> edit packages/jarvis/src/mind.ts -> stop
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
