# Rufus Design System

A repo-level design contract for the Rufus dashboard (`src/dashboard/public/*`). Every UI edit—human or agent (`self.upgrade`)—follows this contract.

---

## Direction

* **Product:** A personal AI chief of staff cockpit where Jayson sees what Rufus senses, decides, and acts on in real time.
* **Character:** Quiet, exact, composed.
* **World:** An aerospace flight deck at night—cool ink-graphite surfaces, hairline calibrated instruments, zero theater.
* **Moments:** Only two places carry visual richness and color:
  1. **The live anatomy plate** (events moving through Senses → Bouncer → Decide → Tools → Sleep).
  2. **The 24-hour wake timeline** (every wake, action, and message at a glance).
  Everything around them stays quiet.
* **Signature:** One restrained **sky-cyan cognition accent (`#5ba8e0`)** reserved strictly for live cognition, active selection, and focus—paired with quiet mono keycaps (`1–9`, `0`, `L`, `G`, `N`) for keyboard-first control.

---

## Color Tokens

One neutral ramp (Ink-Graphite), three legible text roles, one cognition accent, and toned semantic states. No hue-to-hue gradients, no glowing shadows, no neon borders, no radial color blobs.

### Dark (default)

| Role | Token | Value | Use |
| --- | --- | --- | --- |
| Deepest surface | `--sunk` | `#07080d` | Side sheet, segmented control track, inputs |
| Page canvas | `--bg` | `#0b0d14` | Main viewport |
| Raised panel | `--raise` | `#11141c` | Anatomy plate, timeline, Needs-You cards, tooltips |
| Raised control | `--raise-2` | `#1a1e28` | Active tab, hover state |
| Hairline | `--line` | `rgba(238, 240, 245, 0.08)` | Default 1px borders and dividers |
| Strong hairline | `--line-2` | `rgba(238, 240, 245, 0.14)` | Interactive controls, tooltips |
| Primary text | `--ink` | `#eef0f5` | Headlines, active values, primary labels |
| Secondary text | `--ink-2` | `#a3a9b8` | Body prose, descriptions, list items |
| Muted text | `--ink-3` | `#7a8296` | Metadata, timestamps, secondary labels |
| Cognition accent | `--accent` | `#5ba8e0` | Live wake, active node, selected tab/row, focus ring |
| Inbound signal | `--inbound` | `#8cbce0` | Incoming world events on the anatomy plate |
| Verified / ok | `--ok` | `#4cc38a` | Passing status glyphs |
| Attention | `--warn` | `#e5a435` | Needs-You items, pending approvals, turn-cap warnings |
| Error | `--fail` | `#e5484d` | Real failures, crashed wakes, broken senses |

### Light (`data-theme="light"`)

| Role | Token | Value |
| --- | --- | --- |
| Page canvas | `--bg` | `#f5f7fa` |
| Sunk surface | `--sunk` | `#eceff4` |
| Raised panel | `--raise` | `#ffffff` |
| Primary / Secondary / Muted text | `--ink` / `--ink-2` / `--ink-3` | `#111827` / `#4b5565` / `#6b7487` |
| Cognition accent | `--accent` | `#1d6fa5` |
| Semantic ok / warn / fail | `--ok` / `--warn` / `--fail` | `#16a34a` / `#b4690e` / `#dc2626` |

---

## Typography

* **Interface:** `SF Pro Text / Display`, `Geist`, `Inter`, system-ui.
* **Numbers, timestamps, costs, shortcuts:** `SF Mono / Geist Mono / JetBrains Mono` with `font-variant-numeric: tabular-nums`.
* **No third font family and no italic for emphasis.**
* **Sentence case everywhere.** Never use `text-transform: uppercase` with wide tracking on labels or headings.
* **Weights:** `400` default, `500` emphasis, `600` wordmark only. Hierarchy comes from size and text role, never heavy 700–900 headings.

---

## Spacing, Radii & Motion

* **4px grid:** All margins, paddings, gaps, and control heights use multiples of `4px` (`4, 8, 12, 16, 20, 24, 32, 40, 48, 64`).
* **Nested radii:** `--r-sm: 6px` (keycaps, icon buttons, inner tabs), `--r-md: 8px` (inputs, segmented controls, cards, tooltips), `--r-lg: 12px` (anatomy plate, timeline, dialogs).
* **Depth:** Dark mode uses surface steps + hairlines + a subtle top-edge highlight (`inset 0 1px 0 rgba(255, 255, 255, 0.06)`). No colored shadows.
* **Motion:** Single curve `cubic-bezier(0.22, 1, 0.36, 1)`. Transitions stay `120–180ms` on `color`, `background`, `border-color`, `opacity`, `transform` only. No looping breathing glows, no bounce, honor `prefers-reduced-motion`.

---

## Required States & Finish Gate

Every UI change must preserve and visually verify:
1. **Desktop (1280px) and mobile (390px)** layouts without horizontal overflow or clipped controls.
2. **All reachable states:** live awake vs. standby, empty Needs-You, error/stream-dropped banner, selected/focused keyboard states, dark and light themes.
3. **Zero AI-slop tells:** no glowing pills, no emoji icons, no exclamation-mark copy, no decorative gradients, no fake data.
