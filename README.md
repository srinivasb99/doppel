# Doppel

**Capture any web page exactly as you see it — logged in, in every state, with every animation — and turn it into a clean Next.js project.**

Doppel is two tools in one MCP server (plus a web UI):

- **Capture** (`doppel_*`) opens pages logged in: with Doppel's **own browser login** (`doppel_login` signs in for you,
  asking for your password and 2FA code in a local page) or your Brave cookies. It saves
  [SingleFile](https://github.com/gildas-lormeau/single-file-cli) snapshots of any state you click your way to, a
  measured **blueprint** for exact rebuilds (every asset named by role, design tokens, every element's box and styles
  at each breakpoint), records animations with a precise **motion spec** (keyframes, durations, delays, easings), and
  **pixel-compares** a clone with the original (`doppel_compare`) until they match.
- **Hydrate** (`hydrate_*`) converts HTML into a typed **Next.js App Router + TypeScript** project with real React
  components, then verifies it installs, type-checks and builds.

```
doppel_login ─► live page ─► capture + blueprint ─► Next.js project ─► doppel_compare ─► fix ─► identical
 (asks you)      (logged in)   assets · tokens ·                         (pixel diff,        ▲         │
                               layout · screens                          names the CSS)      └─────────┘
```

`doppel_clone` does the whole thing in one call.

---

## Contents

- [Quick start](#quick-start)
- [Requirements](#requirements)
- [Use it from an AI agent (MCP)](#use-it-from-an-ai-agent-mcp)
- [Capture tools](#capture-tools)
- [Logging in](#logging-in)
- [Exact clones: blueprint + compare](#exact-clones-blueprint--compare)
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
| `doppel_capture_page` | SingleFile HTML + full-page screenshot + the Lottie / Rive / video / font files the page loaded, plus `blueprint/` (see [Exact clones](#exact-clones-blueprint--compare)). Optional steps run first. |
| `doppel_capture_flow` | Runs steps (click, press, type, wait…) and saves SingleFile HTML + a screenshot at every marked moment — picked, wrong, success, finish. |
| `doppel_record_motion` | `motion.mp4` trimmed to the moment (optionally cropped to one element), every frame at your fps, a contact sheet, `motion-spec.json` and a readable `MOTION.md`. |
| `doppel_grab_assets` | Every Lottie, Rive, video, font, image and audio file a page uses, with an `assets.json` index. |
| `doppel_clone` | Capture → Next.js project in one go, with the blueprint in `doppel/blueprint/`, `MOTION.md`, `doppel/motion-spec.json`, `doppel/motion.mp4`, `doppel/reference.png` and the animation files in `public/doppel/`. `compare: true` also starts it and pixel-compares it. |
| `doppel_compare` | Pixel diff of a clone (URL, `.html`, or a Next.js project folder it starts for you) against the original (capture folder, PNG or URL) at every breakpoint, with the differing regions, the element on each side and the CSS that differs. |
| `doppel_login` | Signs Doppel's own browser in to a site. You type your username, password and 2FA code in a local Doppel page; Doppel does the rest. |
| `doppel_logins` | Lists Doppel's saved logins, or forgets one. |
| `doppel_pass_check` | Opens Doppel's window on a page behind a human check so you can complete it once; the clearance is kept for that site. |
| `doppel_login_status` | Whether a login reaches a page: `ok`, `logged-out`, or `no-access` (signed in, but that account can't open it). |

Every capture tool takes `auth` (`auto` · `doppel` · `brave` · `none`) and `login` (`auto` · `never`). With
`login: "auto"`, a page that turns out to need a login runs `doppel_login` and retries.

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

## Logging in

Doppel has its own browser, with one persistent profile per site (`~/.doppel/profiles/<site>/`). `doppel_login` signs
it in:

1. A browser window opens on the site, with a **Doppel sign-in tab** next to it (a page served only on `127.0.0.1`
   behind a random token). It shows a short **match code** that Doppel also reports to the agent, so you can tell the
   page is the one you asked for, and a live log of what Doppel is doing in the site's tab.
2. You type your username and password **in the Doppel tab**. Doppel types them into the site at a human pace,
   follows identifier-first flows (email page → password page), and if the site says "incorrect password" it shows you
   that message and asks again.
3. **Two-factor:** when the site asks for a code (SMS, email, authenticator; one box or six), the Doppel tab asks you
   for it. Or paste your authenticator **setup key** once and Doppel generates the codes itself (RFC 6238 TOTP).
4. **Anything else** — "approve on your phone", magic links, passkeys, SSO account pickers, CAPTCHAs — you finish in
   the window. Doppel notices when you're in.
5. Doppel checks the login by opening the page you wanted, then keeps the profile. Captures of that site use it
   automatically from then on.

Tick **Remember on this Mac** and the credentials (and authenticator key) go into the macOS Keychain (service
"Doppel login"). When the site's session expires, Doppel signs in again by itself, headless, without asking.

Your password goes from the Doppel tab straight to the browser in the same process. It is never sent to the AI, never
logged, never written to disk outside the Keychain; tools only ever report a masked account name (`m•••e@acme.com`).
The agent is told never to ask for passwords in chat.

### Human checks, blocks and rate limits

Doppel never solves a CAPTCHA or works around bot protection. It also never just fails on one:

- **Rate limits** (HTTP 429, "too many requests"): it waits (the site's `Retry-After`, else 8s → 20s → 45s) and tries again.
- **Checks that finish on their own** (a few seconds of "checking your browser"): it waits them out without touching them.
- **Checks that need a person** (Cloudflare, reCAPTCHA / hCaptcha / Turnstile, press-and-hold, DataDome, Imperva, Akamai
  access blocks): the capture stops and Doppel opens **its own browser window** on that page, with the Doppel tab
  saying what the site wants. You complete the check; Doppel notices when the real page loads, keeps the clearance in
  its profile for that site (seeded from your Brave cookies, so your logins come along) and the capture continues.
  Later captures of that site go straight through until the site expires the clearance. `doppel_pass_check` does the
  same on demand.
- If a site checks again right after you passed it, Doppel captures that site in a normal visible window from then on.

## Exact clones: blueprint + compare

`doppel_capture_page` (and `doppel_clone`) write a `blueprint/` folder measured on the live page:

| File | What's in it |
| --- | --- |
| `screens/desktop-1440.png`, `tablet-768.png`, `mobile-390.png` | Full-page screenshots, deterministic: lazy content loaded, fonts ready, animations settled |
| `sections/01-….png` | One crop per top-level section, in page order (fixed headers and banners listed as overlays) |
| `assets/logos/`, `icons/`, `hero/`, `backgrounds/`, `illustrations/`, `avatars/`, `videos/`, `fonts/`, `meta/` | Every image, CSS background, mask, inline SVG (with `<use>` sprites inlined), video, poster, canvas, favicon, OG image and font file, named by role and label (`icon-add-issue.svg`, `logo-linear.svg`, `inter-variable-100-900.woff2`) |
| `assets.json` | For each asset: role, label, alt, source URL, natural size, srcset, and every place it's used (element, box, `object-fit`, `background-size`…) |
| `layout.json` | Every visible element (shadow DOM included): box `[x, y, w, h]` at each width, own text, attributes, and its computed styles (defaults and unchanged inherited values left out), plus what changes at each breakpoint |
| `brand.json` | Palette (text/background/border, by usage), type scale, `@font-face` files, radii, shadows, spacing, gradients, CSS variables, media-query breakpoints, logo, favicon |
| `BLUEPRINT.md` | All of it, readable, with the rebuild order |

### Animation and interaction

A static capture keeps CSS animations and CSS `:hover` (the CSS comes along) but not what a page's JavaScript does.
So while capturing, Doppel also records behaviour, **at every breakpoint**:

- **Entrances**: what plays as the page loads (hero text sliding in, elements popping in, SVGs drawing themselves)
  and what plays as each section scrolls into view (fade-up reveals). Doppel loads the page a second time with a
  recorder running from the first parsed frame, so it sees each section's **initial** markup and every change after
  it. The clone's HTML starts in that initial state, the same as the original's first paint, and the player plays the
  entrance, settles on the exact finished state, then starts the section's loop if it has one.
- **Script-driven motion** (typing demos, carousels, charts that draw themselves, framer-motion / GSAP tweens,
  Lottie's SVG renderer, chat lists that scroll themselves): per section, every change to attributes, inline styles,
  classes and markup, every scripted scroll of an inner container, and the Web Animations the scripts start, each
  with its time. Doppel finds the **loop** (the first change happening again) so playback keeps the original rhythm.
  Recorded separately at each width, so JS that positions things for the window size replays the right positions.
- **Hover** (desktop widths): Doppel moves the real mouse over every interactive element and records what the
  page's scripts change on it (enter and leave).
- **Clicks**, limited to UI that only changes the page: tabs, menus, accordions, toggles, carousel arrows,
  "show more". Never links to other pages, buttons inside forms, or anything labelled like an account action (buy,
  send, delete, save, log out…), and navigation is blocked while probing. For each, the transition and the exact
  state it ends in; toggles also record closing. Tab groups are put back afterwards.
- **Canvas / WebGL**: the clone runs the **original's own drawing code** in a live "island" (the page's
  script-enabled snapshot in a cropped frame exactly over the canvas), so it animates and follows the mouse like
  the original. Doppel loads the island during capture and checks it really draws; if not, an animated canvas
  becomes a looping video and a still one a picture.
- **Video** elements come along in the snapshot and play by themselves.

`blueprint/motion/timeline.json` holds it all per width, with the media recorded markup uses in `motion/replay/`, the
island in `motion/islands/` and frames of the original (motion, hover/click results, pointer positions) in
`motion/frames/<width>/`. `doppel_clone` adds `components/DoppelMotion.tsx`: it picks the recording made closest to
the window width (and switches on resize), plays section timelines as they scroll into view, answers hovers and
clicks through delegated listeners, and mounts canvas islands. Add `?doppel-freeze` to the clone's URL for the
static capture.

Then `doppel_compare` closes the loop. It shoots the original and the clone with identical settings at each width,
diffs every pixel (YIQ color distance, like pixelmatch; `threshold: 0` for strict), and reports:

- percent different, page height on both sides, the first row that differs
- the differing **regions**, largest first, each with a `reference | clone | diff` crop
- for each region, the element on both sides and the CSS that differs: `font-size: 18px → clone has 16px`,
  `height: 512px → clone has 498px (-14)`

If the capture recorded behaviour, it checks that too, at every width:

- **entrances**: loads the clone fresh and records it from its first frame, then scrolls to each reveal, and lines
  both up with the original's frames
- **motion**: plays each animated section in the clone, lines it up in time with the original's frames and diffs
  them frame by frame, judged over the area that actually moves (so a frozen clone of a small animation fails)
- **interactions**: does every recorded hover and click on the clone and diffs the result with the original's
- **canvas and the mouse**: moves the mouse over each canvas exactly as during capture and checks the clone's
  canvas reacts the same way

Fix the top region, compare again, repeat until it says `identical` at every width. Mask live content (clocks,
rotating testimonials) with `ignore: [selectors]`.

## What a clone project contains

`doppel_clone` doesn't stop at "looks the same". After generating the project it cleans it up deterministically, and
every clean-up step is checked by `doppel_compare` and undone automatically if it changes anything. The result is
one-to-one and editable whichever model drives Doppel, because no step depends on the model's judgement.

- **Only runtime files, named and placed like a real codebase.** Screens, frames and the blueprint stay in the
  capture folder; the project has a `doppel.json` pointing at it. Every file the app ships gets a readable name and a
  folder, decided by fixed rules:

  ```
  public/images/<section>/hero-illustration.webp     page images, by the section heading they sit under
  public/images/<section>/hero-illustration-750w.jpg every srcset size, so retina screens get sharp images
  public/images/logos|icons|avatars|backgrounds/…    slack.svg, linkedin.svg, two-way-synchronization.svg
  public/videos/work-together-call.mp4               videos (streamed ones rebuilt as files; webm + mp4 share a name)
  public/videos/recordings/keyboard-shortcuts-768.mp4  canvas recordings (2x), named after their card
  public/fonts/inter-100-900-latin.woff2             family read from the font file itself, weight, subset
  public/animations/stay-productive-hotkeys.riv      Rive / Lottie files
  public/styles/site.css                             the page's CSS
  ```

  A name comes from the site's own file name when it means something (Next.js image URLs are unwrapped), then alt
  text, then the label Doppel gave it (never a CSS class name), then the nearest heading. Identical files collapse
  to one. Components are named after their section headings (`WorkTogetherSection`, `UnmatchedProductivityCard`,
  `NavLink`).
- **Real components.** Repeated markup (cards, nav links, footer columns, pricing tiers) becomes one component with
  typed props plus a data array rendered with `.map()`; identical items across the page share one component. Long
  sections are split into subcomponents named after their headings (`Pricing`, `Faqs`, `BotsTakeInitiative`); groups
  of small blocks become parts that return fragments, so no DOM changes. Files stay around 250 lines. If the
  restructured project doesn't pass `next build` (types included), the generated components go back in.
- **Pruned CSS, proven.** The captured stylesheet is cut down to rules something in some state of the page can use
  (every class and attribute value any recording reaches), with kept rules left byte-for-byte. Before anything else
  is compared, Doppel proves the pruned file changes nothing: every element's computed style, `::before`/`::after`
  and box at every width, with the pruned CSS and with the full CSS served in its place. One difference and the full
  CSS ships. Pruning only happens with `compare: true`, where it can be proven. huly.io: 116 KB → 64 KB.
- **Streamed video.** Players like hls.js feed a `<video>` from a `blob:` URL the snapshot can't keep. Doppel keeps
  the HLS playlist and segments the page loaded and rebuilds each stream as one MP4 (segments joined, ffmpeg copies
  them losslessly), matched to its element by duration. Anything else fed through MediaSource (DASH, a custom feed)
  is recorded straight off the element, once through.
- **Motion as code.** Entrances and loops that only change styles compile to CSS `@keyframes` on named classes
  (`.enter-hero-title`) with the recorded values and timing, so they run from first paint with no JavaScript. What
  can't be expressed in CSS (markup swaps, scripted scrolling, hover/click sequences) plays from
  `components/DoppelMotion.tsx` and a slimmed `public/doppel/motion/timeline.json`.
- **Canvases.** A recording of what each canvas drew (still or looping video); canvases that follow the pointer run
  the original page's scripts in a cropped frame, because nothing else can match them (`liveCanvas: true` for all).
- **No consent banners.** Doppel declines non-essential cookies (never accepts) and removes the consent platform's
  markup, which isn't part of the site's design.

The tool result lists everything it did (`tidy`, `structure`, `motionAsCss`) and anything the gate undid.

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
├── public/styles/site.css      the original CSS, @import hoisted, URLs resolved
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

1. **A fresh login copy.** For each run Doppel copies the logins it needs into `~/.doppel/sessions/<id>/`: Doppel's own
   profile for the site if `doppel_login` saved one, otherwise a slim slice of your Brave profile — `Cookies`,
   `Local State`, `Preferences`, `Local Storage`, and only the target site's IndexedDB. Your real profile is only
   read, Brave can stay open, and parallel captures never share a profile.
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
| `DOPPEL_PROFILE_DIR` | `~/.doppel` | Doppel's own site profiles (`profiles/`), temporary session copies (`sessions/`) and `sites.json` |
| `DOPPEL_AUTH` | `auto` | Default login source: `auto`, `doppel`, `brave` or `none` |
| `DOPPEL_CHROME` | — | Use this Chromium browser instead of Brave (for Doppel's own logins and compares) |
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
  profile.mjs             Brave profile copies and Doppel's own per-site profiles
  session.mjs             browser session, login source, asset collection, access checks
  login.mjs               doppel_login: drives sign-in forms, 2FA, hands off to the user
  human-check.mjs         detects checks/blocks/rate limits; hands checks to the user, keeps the clearance
  login-prompt.mjs        the localhost Doppel sign-in page
  vault.mjs               Keychain credentials, TOTP, the saved-logins registry
  blueprint.mjs           measured blueprint: screens, sections, labelled assets, layout, tokens
  animations.mjs          behaviour recording: section motion, hover/click, canvas islands/video, per width
  streams.mjs             streamed video (HLS via MediaSource) rebuilt as plain MP4 files
  templates/DoppelMotion.tsx  the player that goes into cloned projects
mcp/tidy.ts             clone hygiene: every file named and placed by meaning (images/, videos/, fonts/…)
mcp/font-name.ts        a font file's own family name (TTF/OTF, WOFF, WOFF2)
mcp/prune-css.ts        CSS pruned to what any recorded state of the page uses (kept text untouched)
mcp/compile-motion.ts   style-only motion → CSS @keyframes on named classes
mcp/structure.ts        repeated markup → components + typed data + map; long components split (TypeScript AST)
  compare.mjs             doppel_compare: deterministic screenshots, pixel diff, region → element/CSS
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
assets/brand/           the Doppel icon (SVG + PNGs); scripts/render-icons.mjs re-renders them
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
  run; nothing from them is written into captures. Doppel's own site profiles (`~/.doppel/profiles/`) persist until you
  forget the site with `doppel_logins`.
- Passwords and 2FA codes are typed by you into a page served only on `127.0.0.1` behind a random token. They go to
  the browser and, if you ask, the macOS Keychain — never to the agent, logs or capture files.
- Captures can contain whatever the page showed you, including account details. `doppel-captures/` is git-ignored here;
  check before committing captures elsewhere.
- Steps act on your real account: answering a quiz or pressing "Buy" in a flow really does it. Record flows on pages
  where that's fine.
- macOS may ask once to let Brave read "Brave Safe Storage" from the Keychain; choose **Always Allow**.

## Limitations

- Capture needs a Chromium browser; Brave on macOS is the tested path. Remembered logins need the macOS Keychain.
- Login detection is heuristic. Unusual sign-in widgets fall back to "finish in the window", which always works.
- Pixel compares are exact for what a static capture can hold. Live data and randomness differ between any two loads
  of the same page; mask them with `ignore`.
- Behaviour is recorded at the breakpoint widths; at widths in between, the nearest recording plays.
- Hover/click discovery covers elements Doppel can see and safely press. Interactions behind a destructive or
  navigating control (a checkout, a form submit) are skipped on purpose; script those with capture `steps` when it's
  safe to do on that account.
- A canvas island runs the original site's scripts inside the clone (from the clone's own origin, with no access to
  the site's cookies). When those scripts won't run offline, the canvas falls back to its recording.
- Only what your account can open can be captured; a `no-access` result means the site refused that account.
- Motion from `<canvas>` / WebGL and Lottie players isn't in the motion spec (it isn't CSS or Web Animations). It is in
  the video and frames, and the Lottie/Rive source files are saved.
- Converted projects reproduce the captured state; behaviour (menus, forms, data) still needs porting into client
  components — `CONVERSION_REPORT.md` lists where.
