# Doppel

**Capture any web page exactly as you see it — logged in, in every state, with every animation — and turn it into a clean Next.js project.**

Doppel is two tools in one MCP server (plus a web UI):

- **Capture** (`doppel_*`) opens pages in your own browser profile, so pages behind a login work. It saves
  [SingleFile](https://github.com/gildas-lormeau/single-file-cli) snapshots of any state you click your way to,
  records animations as video with a precise **motion spec** (keyframes, durations, delays, easings), and downloads
  the animation files a page uses (Lottie, Rive, video, fonts).
- **Hydrate** (`hydrate_*`) converts HTML into a typed **Next.js App Router + TypeScript** project with real React
  components, then verifies it installs, type-checks and builds.

```
live page ─► capture (logged in) ─► every state ─► motion: video · frames · keyframes · easing
                                         │
                                         └─► Next.js project ─► verify (tsc + next build) ─► refactor
```

`doppel_clone` does the whole thing in one call.

---

## Contents

- [Quick start](#quick-start)
- [Requirements](#requirements)
- [Use it from an AI agent (MCP)](#use-it-from-an-ai-agent-mcp)
- [Capture tools](#capture-tools)
- [Converter tools](#converter-tools)
- [Examples](#examples)
- [What a converted project looks like](#what-a-converted-project-looks-like)
- [How capture works](#how-capture-works)
- [Configuration](#configuration)
- [Web UI](#web-ui)
- [Project layout](#project-layout)
- [Development](#development)
- [Privacy and safety](#privacy-and-safety)
- [Limitations](#limitations)

## Quick start

```bash
git clone https://github.com/srinivasb99/doppel.git
cd doppel
pnpm install
pnpm test        # converter, generated-project typecheck and MCP end-to-end tests
pnpm dev         # web UI on http://localhost:3000
```

Then add the MCP server to your agent (below) and ask it to, for example, *"clone https://example.com into ./example-clone with Doppel"*.

## Requirements

| | Needed for |
| --- | --- |
| Node.js ≥ 20.11 and pnpm | everything |
| [Brave](https://brave.com) (macOS) | the `doppel_*` capture tools — they reuse your Brave login |
| `ffmpeg` (`brew install ffmpeg`) | motion video, frames and contact sheets |
| Chrome / Chromium / Brave / Edge | `hydrate_capture_url` (logged-out captures; auto-detected) |

The capture side is built and tested on macOS with Brave. Other Chromium browsers and platforms can work by pointing
the `DOPPEL_BRAVE_*` settings at their app and profile folders.

## Use it from an AI agent (MCP)

One stdio server exposes all tools. In Claude Code, from any project:

```bash
claude mcp add doppel -- node /path/to/doppel/bin/doppel-mcp.mjs
```

Or in any MCP client's config (Claude Desktop, Cursor, …):

```json
{
  "mcpServers": {
    "doppel": {
      "command": "node",
      "args": ["/path/to/doppel/bin/doppel-mcp.mjs"]
    }
  }
}
```

Inside this repo it's already configured through `.mcp.json`. Debug with the MCP Inspector: `pnpm mcp:inspect`.
(`bin/hydrate-mcp.mjs` still works as an older alias.)

## Capture tools

| Tool | What you get |
| --- | --- |
| `doppel_capture_page` | SingleFile HTML + full-page screenshot, plus the Lottie / Rive / video / font files the page loaded. Optional steps run first. |
| `doppel_capture_flow` | Runs steps (click, press, type, wait…) and saves SingleFile HTML + a screenshot at every marked moment — picked, wrong, success, finish. |
| `doppel_record_motion` | `motion.mp4` trimmed to the moment (optionally cropped to one element), every frame at your fps, a contact sheet, `motion-spec.json` and a readable `MOTION.md`. |
| `doppel_grab_assets` | Every Lottie, Rive, video, font, image and audio file a page uses, with an `assets.json` index. |
| `doppel_clone` | Capture → Next.js project in one go, with `MOTION.md`, `doppel/motion-spec.json`, `doppel/motion.mp4`, `doppel/reference.png` and the animation files in `public/doppel/`. |
| `doppel_login_status` | Whether your browser login reaches a page: `ok`, `logged-out`, or `no-access` (signed in, but that account can't open it). |

### Steps

Flows are lists of steps. Targets are Playwright selectors (`text=…`, `role=…`, `css=…`) or plain CSS.

```json
[
  { "do": "click", "target": "text=Subtraction", "snapshot": "picked" },
  { "do": "press", "key": "3" },
  { "do": "click", "target": "role=button[name=/Check/]", "snapshot": "checked" },
  { "do": "waitFor", "target": "text=Nailed it" },
  { "do": "wait", "ms": 800, "snapshot": "celebration" }
]
```

| Step | Fields |
| --- | --- |
| `click`, `hover` | `target` |
| `press` | `key` (e.g. `"Enter"`, `"3"`), optional `target` |
| `type` | `target`, `text` |
| `scroll` | `target`, or `y` pixels |
| `wait` | `ms` |
| `waitFor` | `target` (waits until visible, up to 15 s) |
| `goto` | `url` |
| `snapshot` | `name` — or add `"snapshot": "name"` to any step |

### The motion spec

While recording, Doppel logs every **CSS animation**, **CSS transition** and **Web Animation** the page runs:

```json
{
  "type": "CSSAnimation",
  "name": "learn-rise",
  "target": "main.mx-auto > div > div.learn-rise.mt-7.flex",
  "duration": 500,
  "delay": 60,
  "cssTimingFunction": "cubic-bezier(0.22, 1, 0.36, 1)",
  "keyframes": [{ "offset": 0, "opacity": "0", "transform": "translateY(14px)" }, { "offset": 1, "opacity": "1", "transform": "none" }],
  "times": [220]
}
```

It also keeps the `@keyframes` rules used, the time of each step, and a trace of inline-style changes so motion
driven by JavaScript (`requestAnimationFrame`, spring libraries) leaves a record too. `MOTION.md` turns it into tables.

## Converter tools

| Tool | What it does |
| --- | --- |
| `hydrate_inspect_html` | Survey a page (`html` / `path` / `url`): scripts, stylesheets, relative asset URLs, inline handlers, forms, media, framework hints, top-level sections, suggested options. |
| `hydrate_convert_html` | Convert into a full project in `outputDir` (refuses non-empty folders unless `overwrite`). Options: `projectName`, `baseUrl`, `splitComponents`, `removeScripts`, `extractAssets`, `keepComments`, `includeReport`. Without `outputDir` it's a dry run that returns the sources. |
| `hydrate_html_to_jsx` | Convert one snippet into a typed function component (+ its CSS and element typings) for an existing codebase. |
| `hydrate_capture_url` | Render a public URL in headless Chrome and save self-contained HTML. Use `doppel_capture_page` for pages behind a login. |
| `hydrate_verify_project` | `npm install` (if needed) → `tsc --noEmit` → optional `next build`; returns pass/fail with the error output. |
| `hydrate_read_report` | Return a project's `CONVERSION_REPORT.md`. |

Prompt: `convert-html-to-nextjs` (source, outputDir) walks an agent through inspect → capture → convert → verify →
make it idiomatic → build.

## Examples

**Clone a page you're logged in to, motion included**

```json
// doppel_clone
{
  "url": "https://app.example.com/dashboard",
  "outputDir": "./dashboard-clone",
  "steps": [{ "do": "click", "target": "text=Open lesson" }, { "do": "wait", "ms": 2000 }]
}
```

Then run `hydrate_verify_project` on `./dashboard-clone`, compare the app with `doppel/reference.png`, and port the
animations listed in `MOTION.md`.

**Record a success animation, cropped to the element**

```json
// doppel_record_motion
{
  "url": "https://app.example.com/quiz",
  "steps": [{ "do": "click", "target": "text=Paris" }, { "do": "click", "target": "text=Check" }],
  "fromStep": 2,
  "region": "[role=status]",
  "fps": 60,
  "tailMs": 1500
}
```

**Command line (without an agent)**

```bash
node -e '
import("./capture/capture.mjs").then(async ({ capturePage }) =>
  console.log(await capturePage({ url: "https://example.com", name: "example" })))'
```

Captures land in `doppel-captures/<site>/<date>-<name>/` with a `manifest.json` describing everything saved.

## What a converted project looks like

```
my-site/
├── app/layout.tsx              root layout + Next `metadata` from <head> (title, description, OG, Twitter, icons, canonical, theme-color)
├── app/page.tsx                the page, composed from section components
├── components/generated/*.tsx  one component per section, named from landmarks/labels/headings (SiteHeader, PricingSection…)
├── components/HydrateRuntime.tsx  replays the original scripts after mount (only if scripts are kept)
├── public/hydrate-capture.css  the original CSS, @import hoisted, URLs resolved
├── public/assets/              images/fonts extracted from data: URIs (type sniffed)
├── types/hydrate-elements.d.ts JSX typings for custom elements (<my-widget>) when used
├── CONVERSION_REPORT.md        stats, a "Needs review" list, and a refactor checklist
│
│   added by doppel_clone:
├── MOTION.md                   the recorded animations as tables, with @keyframes
├── doppel/                     motion-spec.json, motion.mp4, contact-sheet.png, reference.png, capture manifest
└── public/doppel/              Lottie / Rive / video / font files the page used
```

The JSX is real React, not pasted HTML:

- `class`→`className`, `for`→`htmlFor`, ~80 attribute renames, SVG tags and attributes camel-cased
- inline `style` → typed style objects (`WebkitTransform`, CSS custom properties; `!important` reported)
- form fields become uncontrolled (`defaultValue`, `defaultChecked`, `<select defaultValue>`) so they stay editable
- inline whitespace is preserved (`Hello{" "}<b>world</b>`); `<pre>` / `<textarea>` content is exact
- numeric props are numbers (`tabIndex={-1}`, `colSpan={2}`); DOM attributes React's types reject go through a spread so the project still type-checks
- `on*` handlers, `javascript:` URLs and invalid names (`@click`, `:class`) are removed and listed in the report
- JSON-LD is kept as a safe `<script type="application/ld+json">`
- relative `src` / `srcset` / `poster` / stylesheet / `url()` references resolve against `baseUrl`; relative `<a href>` stay relative so they can become routes
- pinned dependency versions, `@/*` path alias, `suppressHydrationWarning` on `<html>` / `<body>`

Every generated project is type-checked in the test suite.

## How capture works

1. **A fresh login copy.** For each run Doppel copies a slim slice of your Brave profile — `Cookies`, `Local State`,
   `Preferences`, `Local Storage`, and only the target site's IndexedDB — into `~/.doppel/sessions/<id>/`. Your real
   profile is only read, and Brave can stay open.
2. **Your real browser.** Brave itself runs headless on that copy through Playwright. Because it's the same app, it
   can decrypt its own cookies with the macOS Keychain, so sites see you as signed in. It presents as a normal
   browser, not an automation one.
3. **Recorders first.** Before any page script runs, Doppel installs a motion recorder (Web Animations API +
   animation/transition events + a style-mutation trace) and starts collecting animation files from network responses.
4. **SingleFile on the live state.** Snapshots run SingleFile's own capture code inside the page *as it is right now*
   — after your clicks — with SingleFile's default options. Resources the page can't fetch itself (CORS) are fetched
   through the browser session with your cookies.
5. **Video.** Recordings are trimmed to the moment you asked for, optionally cropped to one element, then split into
   frames and a contact sheet with ffmpeg.
6. **Clean up.** The profile copy is deleted when the run ends.

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `DOPPEL_CAPTURE_DIR` | `./doppel-captures` | Where captures are written (per call: `outputRoot`) |
| `DOPPEL_BRAVE_APP` | `/Applications/Brave Browser.app/Contents/MacOS/Brave Browser` | Browser binary |
| `DOPPEL_BRAVE_DATA` | `~/Library/Application Support/BraveSoftware/Brave-Browser` | Browser user-data folder |
| `DOPPEL_BRAVE_PROFILE` | `Default` | Profile inside it (e.g. `Profile 1`) |
| `DOPPEL_PROFILE_DIR` | `~/.doppel` | Where temporary profile copies go |
| `DOPPEL_FFMPEG` | `ffmpeg` | ffmpeg binary |
| `HYDRATE_CHROME_PATH` | auto-detected | Browser for `hydrate_capture_url` and the web UI's capture |
| `DEEPSEEK_API_KEY` | — | Optional "AI Organize" (semantic component names) in the web UI; see `.env.example` |

## Web UI

`pnpm dev`, then drop an HTML file or enter a URL: convert, browse and edit files in Monaco, watch a live `next dev`
preview (edits sync with HMR), then download a ZIP or write to a folder. The local API only accepts same-origin JSON
requests, so other websites can't drive the preview runner.

## Project layout

```
capture/                Doppel's capture engine
  profile.mjs             slim, throwaway copies of the browser profile
  session.mjs             browser session, asset collection, access checks
  singlefile.mjs          SingleFile inside the live page
  motion.mjs              in-page motion recorder + collector
  motion-report.mjs       motion-spec.json → MOTION.md
  steps.mjs               interaction steps
  video.mjs               ffmpeg: trim, crop, frames, contact sheet
  capture.mjs             the capture jobs (page, flow, motion, assets, login status)
lib/converter.ts        HTML → Next project (isomorphic: DOMParser in the browser, jsdom in Node)
lib/react-dom-props.ts  per-element prop table generated from @types/react
lib/analyze.ts          page survey used by hydrate_inspect_html
lib/server/             safe file writes, process control, request guard, logged-out capture
mcp/server.ts           MCP server (Hydrate tools)
mcp/doppel-tools.ts     MCP capture tools and doppel_clone
bin/doppel-mcp.mjs      MCP launcher (runs the TypeScript sources through tsx)
app/                    web UI and its API routes
tests/                  vitest suites + fixtures
```

## Development

```bash
pnpm test         # unit + generated-project typecheck + MCP end-to-end
pnpm typecheck    # tsc --noEmit
pnpm dev          # web UI
pnpm mcp          # run the MCP server directly
pnpm mcp:inspect  # MCP Inspector
```

## Privacy and safety

- Profile copies hold session cookies. They live outside the repo in `~/.doppel/sessions/` and are deleted after each
  run; nothing from them is written into captures.
- Captures can contain whatever the page showed you, including account details. `doppel-captures/` is git-ignored here;
  check before committing captures elsewhere.
- Steps act on your real account: answering a quiz or pressing "Buy" in a flow really does it. Record flows on pages
  where that's fine.
- macOS may ask once to let Brave read "Brave Safe Storage" from the Keychain; choose **Always Allow**.

## Limitations

- Capture needs a Chromium browser you're logged in to; Brave on macOS is the tested path.
- Only what your account can open can be captured; a `no-access` result means the site refused that account.
- Motion from `<canvas>` / WebGL and Lottie players isn't in the motion spec (it isn't CSS or Web Animations). It is in
  the video and frames, and the Lottie/Rive source files are saved.
- Converted projects reproduce the captured state; behaviour (menus, forms, data) still needs porting into client
  components — `CONVERSION_REPORT.md` lists where.
