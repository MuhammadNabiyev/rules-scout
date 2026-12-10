# Redesign brief: Rules Scout web UI (for Codex)

## The problem
The current UI (cream paper, Fraunces serif headings, IBM Plex Mono, "stamped" verified badges, ink-on-paper styling) reads as AI-generated. That exact combination is now a recognisable AI default. Judges of developer challenges have seen it hundreds of times and mark it down. The owner says: it must look like a real product that a real team shipped, not like an AI made it.

## Goal
Redesign the local web UI so it looks like a real, shipped internal developer tool: the kind of screen you'd see in Sentry, Linear, Vercel or GitHub's own tooling. Trustworthy, information-first and dense where density helps. The user is a developer who enters online hackathons. They paste a contest URL and need a fast, checkable answer to six questions (country eligible, solo allowed, students only, cash prize, deadline with timezone, what to submit), each with a verbatim quote and source link, or "unverified".

## Hard rules (anti AI-slop)
- No cream/beige/paper backgrounds, no serif display headings, no Fraunces, no "editorial magazine" look, no stamps/seals/rubber-stamp badges, no ink textures.
- No purple/blue gradients, no glassmorphism, no glow, no big soft shadows, no rounded-everything card grids, no emoji, no decorative icons, no centered hero, no marketing taglines.
- No fake data or lorem. Use the real runs that the app loads from `runs/`.
- One deliberate type choice (a good grotesk or neo-grotesk UI face, plus a mono face only for code, quotes and IDs). Serve fonts locally or via Google Fonts (the CSP already allows fonts.googleapis.com / fonts.gstatic.com).
- One neutral base and one functional accent. Status colours (verified / unverified / error) must be meaningful, accessible (WCAG AA at least) and not garish.
- A real product's details: consistent 4/8 px spacing scale, aligned table columns, tabular numbers, proper empty, loading and error states, visible focus rings, keyboard use, sensible line lengths, and a clear hierarchy so the verdict is readable at a glance.
- Must look right at 1440 px and at 390 px wide.

## Scope (files you may change)
- `src/web/public/index.html`, `src/web/public/style.css`, and markup-producing parts of `src/web/public/app.js`.
- **Keep these selectors and structure working**, because `video/capture-ui.py` measures them: `#scout-form`, `#submit`, `#compare` (with `thead`, `tbody tr`, `th/td`), `#compare-title`, `#history` (`tbody tr`, each with a `button`), `#history-title`, `#result` (uses `hidden`), `#result-title`, `#verdict .claim` (with `dt`, `.badge`, `.value`, `.quote`, `.source`, `.reason`), `#verdict > p`, `#verdict .status`, `#run-meta`. You may restyle, re-order inside them and add wrappers. Do not rename or remove them. In the compare table, the cell before the last one must still contain the "n/6" verified count.
- `video/render-layers.py`: the title card, the close card and the cover image use the same old paper/Fraunces look. Restyle them to match the new UI: plain and confident, like a product launch frame, not a poster.
- Do not change the server, agent, tools, tests or CSP, except to allow a font host if needed.

## Verify
- Run the web UI with `npm run web` (port 4317). It needs no API keys to show stored runs. Open it at 1440 and 390 px and check the verdict view, the compare table and the history.
- Remove the old `.impeccable` suppressions for fraunces and cream-palette from `.impeccable/config.json`. Then run `npx impeccable detect src/web/public` and fix what it reports.
- `npm test` must still pass.
- Report what you changed, which fonts and colours you chose and why, and anything you could not do.
