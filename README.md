# Rufus

A personal AI chief of staff built on **`.rf`** — a small programming language where natural language, semantic verification, and human-in-the-loop approvals are first-class primitives.

---

## Why `.rf`?

Most AI agents mash prompts, tool calls, retries, and approval logic into fragile glue code. Rufus splits the job cleanly:

- **Exact code** owns I/O, schedules, receipts, and state.
- **`.rf`** owns meaning — `spec` types for semantic verification, `ask` for typed AI or human queries, and a durable runtime that checkpoints every step.

```rust
struct Flight { code: str, depart: Time, arrive: Time }

spec FlightChange = airline email changing a flight time or gate;
spec OwnerReply   = warm, plain English, backed by its inputs
  where self.sentences() <= 4;

fn handle_flight(email: Email) {
  let flight: Flight = ask fast "extract updated flight from {email}"?;
  let existing = calendar.find(flight.code)?;
  if existing.depart == flight.depart { return; }

  // Suspends durably to disk until you reply yes or no
  if !ask human "Move {flight.code} on your calendar to {flight.depart}?" {
    return;
  }

  let receipt = calendar.update(existing, flight);
  let msg: OwnerReply = ask fast "confirm the update from {receipt}"?;
  owner.send(msg);
}
```

---

## What the `.rf` compiler & runtime give you out of the box

1. **Durable execution & `ask human`:** Every step is checkpointed to disk; waiting hours for a human reply (or restarting your Mac) resumes on the exact line without re-running prior steps.
2. **Idempotent writes:** Declared `tool write` calls are keyed by `(runId, stepId)` so crash recovery never double-sends a message or double-updates a calendar.
3. **Hard resource budgets:** Every run and `Session` enforces `maxCostUsd`, `maxTurns`, and `maxDurationMs` limits.
4. **Uniform tracing, `$0` replay & evals:** Every `ask`, `spec` check, and write is logged to `traces.jsonl` and can be replayed deterministically in milliseconds for `$0`.
5. **Compile-time safety:** Catches `{expr}` interpolation typos (`E001`), unknown specs (`E002`), and non-serializable handles held across `ask human` (`E005`) before code runs.
6. **Shape repair & `$0` `where`-first verification:** Coerces minor JSON formatting quirks into structs automatically and runs deterministic `where` checks before calling the semantic verifier.
7. **Semantic cache & Meaning JIT:** Memoizes identical `ask` calls at `$0` and distills repeated `spec` classifications into a fast local classifier automatically.

---

## Repository structure

```text
packages/
  lang/        # .rf lexer, parser, static checker, JS/TS codegen, 7-pillar runtime, Claude CLI provider & CLI
  rufus/    # Rufus itself:
    rufus.rf   # Core brain (owner routing, risky-action gate, grounded replies)
    brains/    # Modular .rf brains (bouncer.rf, planner.rf, speaker.rf)
    src/
      senses/  # Telegram, Gmail, Calendar, Repos, Active App + SenseManager
      tools/   # Bounded shell, workspace files, comms + executePlan dispatcher
      memory.ts     # Local BM25 + recency memory index
      scheduler.ts  # Durable watches & recurring timers
      daemon.ts     # Background daemon (:8788 /health & /status)
      dashboard.ts  # .rf-native live trace dashboard (:4748)
      cli.ts        # Rufus CLI
```

---

## Getting started

Requires **Node.js 20+**, `pnpm`, and the [Claude CLI](https://docs.anthropic.com/en/docs/claude-code).

```bash
git clone https://github.com/JaysonLovesJesus/rufus.git
cd rufus
pnpm install
pnpm check
```

Workspace data lives locally in `~/.rufus` by default (override with `--workspace <dir>` or `RUFUS_DIR`).

---

## Commands

| Command | What it does |
| --- | --- |
| `pnpm rufus start` | Start the Rufus daemon (`:8788`), senses, scheduler, and live dashboard (`:4748`) |
| `pnpm rufus dashboard` | Run the `.rf`-native live dashboard only (`http://127.0.0.1:4748`) |
| `pnpm rufus wake "<message>"` | Trigger one wake directly from the terminal |
| `pnpm rufus goals` | List active goals (add one with `--add "<title>" "<target>"`) |
| `pnpm rufus pending` | List runs currently suspended on `ask human` |
| `pnpm rufus answer <runId> <yes\|no>` | Resume a suspended run from its durable checkpoint |
| `pnpm rufus replay <runId>` | Replay a recorded trace deterministically at `$0` |
| `pnpm lang check <file.rf>` | Parse and statically check a `.rf` file |
| `pnpm lang compile <file.rf>` | Print the compiled JS/ESM output of a `.rf` file |
| `pnpm lang run <file.rf> --fn <name>` | Execute a `.rf` function live on Claude |
| `pnpm lang build <entry.rf> --out <dir>` | Compile a multi-file `.rf` project to runnable `.mjs` modules |
| `pnpm check` | Run `tsc --noEmit` and the full Vitest suite |

---

## License

MIT
