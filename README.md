# Doppel

**Capture any page exactly as you see it — logged in, every state, every animation — and turn it into a clean Next.js project.**

Doppel = a capture engine (your own Brave, logged in, SingleFile + video + motion specs) + **Hydrate**, the HTML → Next.js converter.

```
live page ──► capture (logged in) ──► states ──► motion (video, frames, keyframes, easing) ──► Next.js project ──► verify
```

## Capture side (`doppel_*` tools)

Pages open in your installed **Brave** on a fresh, slim copy of your Brave profile (cookies, local storage and the
site's IndexedDB), so anything you're signed in to in Brave works here. Your real profile is only read; copies live
in `~/.doppel/sessions/` and are deleted after each run.

| Tool | What you get |
| --- | --- |
| `doppel_capture_page` | SingleFile HTML + screenshot, plus the Lottie / Rive / video / font files the page loaded |
| `doppel_capture_flow` | Steps (click, press, type, wait…) with SingleFile HTML + screenshot at every marked state |
| `doppel_record_motion` | `motion.mp4` (trimmed, optionally cropped to one element), every frame, a contact sheet, `motion-spec.json` and `MOTION.md` |
| `doppel_grab_assets` | Every Lottie, Rive, video, font, image and audio file, with `assets.json` |
| `doppel_clone` | All in one: capture → Next.js project, with `MOTION.md`, `doppel/motion-spec.json`, `doppel/motion.mp4`, `doppel/reference.png` and the animation files in `public/doppel/` |
| `doppel_login_status` | ok / logged-out / no-access for a URL |

`motion-spec.json` lists every CSS animation, CSS transition and Web Animation that ran — target element, keyframes,
duration, delay, easing (`cssTimingFunction` for CSS animations) — plus the `@keyframes` rules used, step marks, and a
trace of inline-style changes for JavaScript-driven motion. `MOTION.md` is the readable version.

Steps look like `{ "do": "click", "target": "text=Check", "snapshot": "checked" }`. Targets are Playwright selectors
(`text=…`, `role=…`, `css=…`) or CSS. Other steps: `press`, `type`, `hover`, `scroll`, `wait`, `waitFor`, `goto`, `snapshot`.

Captures go to `doppel-captures/<site>/<date>-<name>/` in the folder the agent works in (override with `outputRoot`
or `DOPPEL_CAPTURE_DIR`). Settings: `DOPPEL_BRAVE_APP`, `DOPPEL_BRAVE_DATA`, `DOPPEL_BRAVE_PROFILE`,
`DOPPEL_PROFILE_DIR`, `DOPPEL_FFMPEG`. Needs `ffmpeg` for video. macOS may ask once to let Brave read
"Brave Safe Storage"; choose Always Allow.

Heads-up: flows that answer questions or press buttons act on your real account on that site.

## Converter side (Hydrate)

Turn any HTML page into a clean **Next.js (App Router) + TypeScript** project — from a web UI, or through the `hydrate_*` tools.

```
HTML file / URL ──► inspect ──► convert ──► verify (tsc + next build) ──► refactor
```

## What you get

```
my-site/
├── app/layout.tsx              root layout + Next `metadata` from <head> (title, description, OG, Twitter, icons, canonical, theme-color)
├── app/page.tsx                the page, composed from section components
├── components/generated/*.tsx  one component per section, named from landmarks/labels/headings (SiteHeader, PricingSection…)
├── components/HydrateRuntime.tsx  replays the original scripts after mount (only if scripts are kept)
├── public/hydrate-capture.css  the original CSS, @import hoisted, URLs resolved
├── public/assets/              images/fonts extracted from data: URIs (type sniffed)
├── types/hydrate-elements.d.ts JSX typings for custom elements (<my-widget>) when used
└── CONVERSION_REPORT.md        stats, a "Needs review" list, and a refactor checklist
```

The JSX is real React, not pasted HTML:

- `class`→`className`, `for`→`htmlFor`, ~80 attribute renames, SVG tags/attributes camel-cased
- inline `style` → typed style objects (`WebkitTransform`, CSS custom properties, `!important` reported)
- form fields become uncontrolled (`defaultValue`, `defaultChecked`, `<select defaultValue>`) so they stay editable
- inline whitespace is preserved (`Hello{" "}<b>world</b>`), `<pre>`/`<textarea>` content is exact
- numeric props are numbers (`tabIndex={-1}`, `colSpan={2}`); DOM attributes React's types reject go through a spread so the project still type-checks
- `on*` handlers, `javascript:` URLs and invalid names (`@click`, `:class`) are removed and listed in the report
- JSON-LD is kept as a safe `<script type="application/ld+json">`
- relative `src`/`srcset`/`poster`/stylesheet/`url()` references resolve against `baseUrl`; relative `<a href>` stay relative so they can become routes
- pinned dependency versions, `@/*` path alias, `suppressHydrationWarning` on `<html>`/`<body>`

Every generated project is type-checked in the test suite, including real-world captures.

## Setup

```bash
pnpm install
pnpm dev          # web UI on http://localhost:3000
pnpm test         # unit + generated-project typecheck + MCP end-to-end
pnpm typecheck
```

Node ≥ 20.11. URL capture needs Chrome/Chromium (auto-detected, or set `HYDRATE_CHROME_PATH`). Copy `.env.example` to `.env.local` for the optional AI rename feature.

## MCP server

One stdio server with both halves (`doppel_*` capture tools and `hydrate_*` converter tools).

**Claude Code** — already configured for this folder via `.mcp.json`. To use it from any project:

```bash
claude mcp add doppel -- node /Users/srinivasbajin/Files/Doppel/bin/doppel-mcp.mjs
```

**Claude Desktop / Cursor / others** — add to the client's MCP config:

```json
{
  "mcpServers": {
    "doppel": {
      "command": "node",
      "args": ["/Users/srinivasbajin/Files/Doppel/bin/doppel-mcp.mjs"]
    }
  }
}
```

Debug with the MCP Inspector: `pnpm mcp:inspect`.

### Tools

| Tool | What it does |
| --- | --- |
| `hydrate_inspect_html` | Survey a page (`html` / `path` / `url`): scripts, stylesheets, relative asset URLs, inline handlers, forms, media, framework hints, top-level sections, and suggested options. |
| `hydrate_convert_html` | Convert to a full project in `outputDir` (refuses non-empty dirs unless `overwrite`). Options: `projectName`, `baseUrl`, `splitComponents`, `removeScripts`, `extractAssets`, `keepComments`, `includeReport`. Without `outputDir` it's a dry run that returns the sources. |
| `hydrate_html_to_jsx` | Convert one snippet into a typed function component (+ its CSS and any element typings) for an existing codebase. |
| `hydrate_capture_url` | Render a URL in headless Chrome and save a self-contained HTML (single-file-cli). Use for JS-rendered sites. |
| `hydrate_verify_project` | `npm install` (if needed) → `tsc --noEmit` → optional `next build`; returns pass/fail with error output. |
| `hydrate_read_report` | Return a project's `CONVERSION_REPORT.md`. |

Prompt: `convert-html-to-nextjs` (source, outputDir) walks an agent through inspect → capture → convert → verify → make it idiomatic → build.

## Web UI

Drop an HTML file or enter a URL, convert, browse/edit files in Monaco, see a live `next dev` preview (edits sync with HMR), then download a ZIP or write to a folder. The local API only accepts same-origin JSON requests, so other websites can't drive the preview runner.

## Layout

```
lib/converter.ts        HTML → Next project (isomorphic: DOMParser in the browser, jsdom in Node)
lib/react-dom-props.ts  per-element prop table generated from @types/react
lib/analyze.ts          page survey used by hydrate_inspect_html
lib/node-dom.ts         jsdom parser for Node
lib/server/             safe file writes, process control, request guard, capture
mcp/server.ts           MCP server
app/api/*               web UI backend (capture, preview, sync, logs, AI organize)
tests/                  vitest suites + fixtures
```
