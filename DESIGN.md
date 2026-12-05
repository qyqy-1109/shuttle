# Shuttle Design System — Warm Atelier Paper & Ink

Anchored on **`07-warm-organic-soft` (`Claude` × `Notion` × `Paper`)** paired with **`03-saas-dashboard-precision` (`interface-design`)** for human-first multi-agent roundtable collaboration.

## 1. Design Intent & World

- **Who & Why**: A human director coordinating 2–5 AI craftspeople (`DSH`, `Qoder`, `Claude Code`, `Codex`, `Antigravity`) across long reading, planning, and code-review sessions.
- **Visual Feeling**: Calm like a studio roundtable and tactile paper notebook — deliberately breaking away from cold blue-on-black developer monitoring templates.
- **Signature Elements**:
  1. **Floating Alabaster Paper Stage (`#FAF8F3`)** resting inside a **Warm Linen Frame (`#F3EFE6`)** with 3-layer micro-elevation.
  2. **Live Roundtable Seat Cluster** in the stage header showing every connected/active AI partner around the table.
  3. **Editorial Serif Headings + Humanist Sans Body + Dark Contrast Code Surfaces (`#181715`)** with **Terracotta Clay (`#B85335`)** primary actions and **Warm Sand (`#ECE6DA`)** human message notes.
  4. **Cohesive Warm Espresso Night Mode (`[data-theme="dark"]`)** (`#161513` / `#1E1D1A` / `#282622`) preserving warm color temperature day and night.

## 2. Core Tokens

| Token | Warm Paper (Default) | Warm Espresso (Dark) | Role |
| :--- | :--- | :--- | :--- |
| `--bg` | `#f3efe6` | `#161513` | Outer linen / espresso desk frame & navigation rail |
| `--panel` | `#faf8f3` | `#1e1d1a` | Floating alabaster paper stage & primary cards |
| `--panel2` | `#ece6da` | `#282622` | Sand secondary pills, inset chips & user message notes |
| `--text` | `#181715` | `#f5f2eb` | Deep warm charcoal / parchment primary ink |
| `--muted` | `#4a463f` | `#b5afa4` | Secondary body & metadata ink |
| `--dim` | `#5c574f` | `#918b80` | Quiet timestamps, hints & captions |
| `--terra` | `#b85335` | `#d97757` | Signature terracotta primary CTA & active focus |
| `--green` | `#166534` | `#5db872` | Standby presence & approved deliverables |
| `--amber` | `#8f4700` | `#e09f3e` | Pending review & questions |
| `--red` | `#b42318` | `#e56b6b` | Blockers & destructive confirmations |

## 3. Concentric Geometry & Motion

- **Concentric Radii (`better-ui`)**: Floating stage `20px`; outer recipe/composer cards `18px` (`10px` inner control radius + `8px` padding); pills `999px`.
- **Tactile Physics (`emil-design-eng` & `better-motion`)**: `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)`; `scale(0.96)` press feedback; `0ms` instant `Ctrl+K` palette; trigger-anchored `@` popover (`bottom left`).
