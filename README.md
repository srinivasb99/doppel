# Hydrate

Turn any HTML page into a clean **Next.js (App Router) + TypeScript** project — from a web UI, or from an AI agent through the **Hydrate MCP server**.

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

Stdio server exposing the converter to any MCP client.

**Claude Code** — already configured for this folder via `.mcp.json`. To use it from any project:

```bash
claude mcp add hydrate -- node /Users/srinivasbajin/Files/Hydrate/bin/hydrate-mcp.mjs
```

**Claude Desktop / Cursor / others** — add to the client's MCP config:

```json
{
  "mcpServers": {
    "hydrate": {
      "command": "node",
      "args": ["/Users/srinivasbajin/Files/Hydrate/bin/hydrate-mcp.mjs"]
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
