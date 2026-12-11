---
colors:
  accent: "host theme hue.interactive.200"
  background: "host theme background.base ?? background.default"
  text: "host theme text.base ?? text.default"
  text-muted: "host theme text.muted ?? text.subdued"
  success: "host theme text.feedback.success.base ?? theme.success"
  warning: "host theme text.feedback.warning.base ?? theme.warning"
  error: "host theme text.feedback.error.base"
  info: "host theme text.feedback.info.base"
  on-accent: "contrast foreground computed from accent against text and background"
typography:
  state:
    fontFamily: "inherit (host terminal)"
    fontSize: "inherit"
    lineHeight: "1"
  label:
    fontFamily: "inherit (host terminal)"
    fontSize: "inherit"
    lineHeight: "1"
  value:
    fontFamily: "inherit (host terminal)"
    fontSize: "inherit"
    lineHeight: "1"
rounded:
  panel: "0"
spacing:
  panel-y: "1 cell"
  panel-right: "1 cell"
  panel-left: "0"
  section-gap: "0 (tight; no blank lines between sections)"
  row-gap: "1 cell (header to first row only)"
  tight-row-gap: "0"
  label-width: "6 cells"
  session-indent: "2 cells"
components:
  sidebar-panel:
    backgroundColor: "{colors.background}"
    rounded: "{rounded.panel}"
    padding: "1 cell top, 1 cell bottom, 1 cell right, 0 left"
    typography: "{typography.value}"
  name-chip:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    padding: "0 1 cell right"
    typography: "{typography.value}"
  label-value-row:
    textColor: "{colors.text}"
    typography: "{typography.value}"
    size: "full width; label fixed at 6 cells"
  run-state-row:
    textColor: "{colors.text}"
    typography: "{typography.state}"
    size: "full width; state segment never truncates"
  agent-row:
    textColor: "{colors.text}"
    typography: "{typography.value}"
    size: "compact; fixed left cell holds dot, name, and count"
  session-row:
    textColor: "{colors.text}"
    typography: "{typography.value}"
    padding: "0 0 0 2 cells"
    size: "full width; title truncates, age stays muted"
---

# Design System: Guildhall

## 1. Overview

**Creative North Star: "The Ledger Page"**

Guildhall's interface is a page from a working ledger: brief, terse, and accountable. It sits inside OpenCode's sidebar, borrows the host theme wholesale, and spends its own design on order — what is running, what is waiting, and what configuration governs both. Nothing on the page claims progress the ledger cannot show.

The voice is quiet and evidence-first. Labels name the account, values carry the fact, and color appears only where it changes a decision: a run's state, a degraded mode, a fault. Decoration, marketing chrome, and bright dashboard furniture are anti-references; the page would rather leave a cell empty than fill it with noise.

**Key Characteristics:**

- Ledger-true: every displayed fact comes from the run ledger or the resolved configuration; nothing is decorative or estimated into existence.
- Host-borrowed color: all colors resolve from the OpenCode theme at runtime; Guildhall owns no palette of its own.
- State before detail: run state leads its row; labels and state words are never sacrificed to fit.
- Expand in place: agents reveal their sessions where they stand; navigation happens only on an explicit click.

## 2. Colors

The palette is resolved from the host theme (`resolveSidebarPalette` in `src/adapter/tui.tsx`), mirroring oh-my-opencode-slim's palette derivation exactly. Unreadable values fall back to host default rendering rather than guessed colors.

- **Page Ground** (`background`): the panel surface, `background.base ?? background.default`. A ground, never a statement.
- **Ledger Ink** (`text`): primary reading color, `text.base ?? text.default`. Carries values, names, and counts.
- **Faded Ink** (`text-muted`): labels, ages, counts, and secondary annotation, `text.muted ?? text.subdued`. The page's quiet majority.
- **Seal Accent** (`accent`): `hue.interactive.200`, used for exactly one thing — the Guildhall name chip in the header. Its readable foreground (`on-accent`) is computed by luminance contrast against the accent.
- **Approval Stamp** (`success`): `text.feedback.success.base ?? success`. An active run's state word, a running session's dot.
- **Caution Stamp** (`warning`): `text.feedback.warning.base ?? warning`. Degraded modes and config problems that are not yet faults.
- **Fault Stamp** (`error`): `text.feedback.error.base`. Stopped runs and config errors.
- **Note Stamp** (`info`): `text.feedback.info.base`. Reserved for informational state; falls back to faded ink where unsupported.

**The Ink and Signal Stamps Rule.** Neutrals carry the page; semantic colors are stamps reserved for state — approval, caution, fault, note — and never for decoration, emphasis, or branding beyond the seal.

**The Seal Rule.** The accent appears only on the name chip. If a second accent-colored element appears anywhere else, it is a defect.

## 3. Typography

Guildhall sets no typeface, size, or weight of its own; the host terminal supplies them. Type design here is role design: three roles distinguished by color and position, not by font.

- **State** leads the Run row, in the run's semantic stamp color, and never truncates.
- **Label** is fixed-width `6 cells` (wider only for `Degraded`), always in faded ink, always fully visible.
- **Value** is ledger ink: config values wrap at word boundaries rather than ellipsizing mid-phrase or pushing their label; only the run row's tail truncates.

**The Host Type Rule.** Guildhall defines no font tokens beyond inheritance from the host terminal. Hierarchy comes from role, color, and position — never from size, weight, or family changes.

## 4. Layout

The panel is a single column: header, then the Run account, then agents, then configuration. Sections sit tight with no blank lines between them (`0`); the only gap is `1 cell` between the header and the first row. Session rows indent `2 cells` beneath their agent.

Config values never ellipsize mid-phrase: they are shortened at the source (unconfigured tiers hidden, shared states sharing one suffix) and wrap at word boundaries when longer configured values still overflow. Labels and state words never truncate; only the run row's tail after the state word may shorten. Model identifiers are shortened at the source rather than clipped mid-word by layout.

**The Never-Ellipsize-the-Label Rule.** Labels and state words are structural and always fully visible; only the value that follows them may truncate.

**The Expand-in-Place Rule.** Clicking an agent expands its sessions directly beneath it, one agent at a time. Context is never lost to a navigation or a modal.

## 5. Elevation & Depth

The page is flat. There is no border, no shadow, and no layered surface; separation comes from spacing (tight rows, one gap under the header), faded-ink labels, and the single accent seal in the header.

**The Flat Page Rule.** Depth is expressed by spacing and ink weight only. No borders, shadows, or raised surfaces are added to the panel at any level.

## 6. Shapes

Corners are square (`rounded.panel: 0`) and the panel has no outline. The register is a ruled ledger page, not app chrome: straight edges, square cells, no rounding anywhere.

**The Square Corner Rule.** Nothing on the page is rounded and nothing is outlined. Squareness is the shape language.

## 7. Components

- **Sidebar Panel**: the borderless column itself — `1 cell` padding top, bottom, and right, none left, full sidebar width. Always present; collapses to its header via the chevron toggle.
- **Panel Header**: chevron (`▼` open / `▶` closed, `2 cells` wide), the Guildhall seal chip (accent ground, computed contrast ink), and the version at right in faded ink. The whole row toggles collapse.
- **Label-Value Row**: the workhorse. Faded-ink label fixed at `6 cells`, gap of `1 cell`, then a truncating value. Run, Tiers, Caps, Env, Agents, Cue, Degraded, and Result all use it.
- **Run State Row**: state word first in its stamp color (`active` approval, `stopped` fault, `finished` faded), then run id and counts (`D/T done · W working`) in ink and faded ink. The state segment is `flexShrink 0`; only the tail truncates.
- **Agent Row**: compact single row — small status dot (approval while running, info `✦` with session history, faded `•` idle), name and `▸n`/`▾n` session count at left, the newest session's short model name right-aligned when the host reports one. Clicking toggles its session list; at most one agent is open.
- **Session Row**: indented `2 cells`, status dot, truncating title, faded relative age. Clicking opens that session's view (`ui.router.navigate`, tab-focus fallback).

**The State-First Rule.** In the Run row the state word leads and never truncates; identifiers and counts yield width before state ever does.

## 8. Do's and Don'ts

- Do let semantic stamps carry state (active, degraded, stopped, error) and keep everything else in ledger ink or faded ink.
- Do keep labels and state words fully visible; truncate only the value that follows them.
- Do expand agent sessions in place, one agent at a time, and open a session only on an explicit click.
- Do degrade silently to host defaults when a theme value or host API is unreadable.
- Don't add borders, shadows, rounded chrome, or decorative color to the panel.
- Don't let model identifiers or values push labels or state words off the page.
- Don't claim progress, health, or savings the ledger or host data cannot show.
- Don't invent theme fields; resolve defensively and fall back to host rendering.
