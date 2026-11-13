/**
 * Prunes a captured stylesheet down to what the page can actually use, without rewriting a single kept byte.
 *
 * A style rule is kept when everything one of its selectors requires (classes, ids, tags, attributes and values) exists
 * in some state the page reaches: the page itself, every class an element ever gets, every attribute value it ever
 * takes, and every piece of markup a recording swaps in. Over-inclusive on purpose: it can keep a rule that never
 * applies, never drop one that does. Interaction pseudo-classes (:hover, :focus…) and pseudo-elements are ignored. @media / @supports / @layer / @container keep their used rules. @keyframes, @font-face and
 * @property stay only if something kept refers to them. A selector the matcher can't evaluate is kept, never dropped.
 */

type Node = { kind: "rule"; prelude: string; body: string; start: number; end: number } | { kind: "at"; name: string; prelude: string; body: string | null; children: Node[] | null; start: number; end: number };

/** Splits CSS into rules and at-rules, tracking strings, comments, parentheses and nesting. Text is never normalised. */
function parse(css: string, from = 0, to = css.length): Node[] {
  const out: Node[] = [];
  let i = from;
  const skipWs = () => {
    for (;;) {
      while (i < to && /\s/.test(css[i])) i++;
      if (css.startsWith("/*", i)) {
        const e = css.indexOf("*/", i + 2);
        i = e < 0 ? to : e + 2;
      } else break;
    }
  };
  /** If position j starts a string, escape, comment or unquoted url(…), returns the index of its last char; else -1. */
  const opaque = (j: number): number => {
    const c = css[j];
    if (c === "\\") return j + 1;
    if (c === '"' || c === "'") {
      let k = j + 1;
      for (; k < to && css[k] !== c; k++) if (css[k] === "\\") k++;
      return k;
    }
    if (c === "/" && css[j + 1] === "*") {
      const e = css.indexOf("*/", j + 2);
      return e < 0 ? to : e + 1;
    }
    if ((c === "u" || c === "U") && /^url\(\s*[^"'\s)]/i.test(css.slice(j, j + 6))) {
      let k = css.indexOf("(", j) + 1;
      for (; k < to && css[k] !== ")"; k++) if (css[k] === "\\") k++;
      return k;
    }
    return -1;
  };
  const scanTo = (stops: string): number => {
    // index of the first stop char at depth 0 (outside strings/comments/escapes/parens), or `to`
    let depth = 0;
    for (let j = i; j < to; j++) {
      const c = css[j];
      const skip = opaque(j);
      if (skip >= 0) j = skip;
      else if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (depth === 0 && stops.includes(c)) return j;
    }
    return to;
  };
  const block = (open: number): number => {
    // index of the matching "}" for the "{" at `open`
    let depth = 0;
    for (let j = open; j < to; j++) {
      const c = css[j];
      const skip = opaque(j);
      if (skip >= 0) j = skip;
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return j;
    }
    return to - 1;
  };
  while (i < to) {
    skipWs();
    if (i >= to) break;
    const start = i;
    if (css[i] === "@") {
      const stop = scanTo("{;");
      const head = css.slice(i, stop).trim();
      const name = (head.match(/^@([\w-]+)/)?.[1] ?? "").toLowerCase();
      if (stop >= to || css[stop] === ";") {
        out.push({ kind: "at", name, prelude: head, body: null, children: null, start, end: Math.min(to, stop + 1) });
        i = stop + 1;
        continue;
      }
      const close = block(stop);
      const nested = ["media", "supports", "layer", "container", "document", "-moz-document", "scope", "starting-style"].includes(name);
      out.push({ kind: "at", name, prelude: head, body: css.slice(stop + 1, close), children: nested ? parse(css, stop + 1, close) : null, start, end: close + 1 });
      i = close + 1;
    } else {
      const stop = scanTo("{");
      if (stop >= to) break;
      const close = block(stop);
      out.push({ kind: "rule", prelude: css.slice(i, stop).trim(), body: css.slice(stop + 1, close), start, end: close + 1 });
      i = close + 1;
    }
  }
  return out;
}

/** Selector list → selectors, splitting on top-level commas only. */
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let j = 0; j < list.length; j++) {
    const c = list[j];
    if (c === "(" || c === "[") depth++;
    if (c === ")" || c === "]") depth--;
    if (c === "," && depth === 0) {
      out.push(cur.trim());
      cur = "";
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** What to test in the DOM: drop pseudo-elements and state pseudo-classes, keep structure. */
function forMatching(sel: string): string | null {
  let s = sel
    .replace(/(?<!\\)::?(before|after|first-line|first-letter|placeholder|selection|marker|backdrop|file-selector-button|cue|-webkit-[\w-]+|-moz-[\w-]+|-ms-[\w-]+)(\([^)]*\))?/gi, "")
    .replace(/(?<!\\):(hover|focus|focus-visible|focus-within|active|visited|link|any-link|target|checked|indeterminate|default|enabled|disabled|read-only|read-write|placeholder-shown|autofill|-webkit-autofill|valid|invalid|required|optional|in-range|out-of-range|user-invalid|user-valid|open|closed|popover-open|modal|fullscreen|defined|playing|paused|current|past|future)\b/gi, "")
    .trim();
  if (!s) s = "*";
  if (/^[>+~]/.test(s)) s = `* ${s}`;
  if (/[>+~]\s*$/.test(s)) s = `${s} *`;
  return s;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };
/** Attribute values as the DOM sees them (class="[&amp;_canvas]:h-full" is the class [&_canvas]:h-full). */
const decodeEntities = (v: string) =>
  v.includes("&")
    ? v.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) =>
        e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : (ENTITIES[e.toLowerCase()] ?? all),
      )
    : v;

export type PruneStates = {
  /** Markup the page's sections are set to at some point (recorded snapshots and swapped-in HTML), per root id. */
  snapshots: { rootId: string; html: string }[];
  /** Attribute values elements take on during recordings. */
  attrs: { id: string; name: string; value: string | null }[];
};

export function pruneCss(css: string, html: string, states: PruneStates): { css: string; before: number; after: number; rulesKept: number; rulesDropped: number } {
  // Every class, id, tag and attribute (name and name=value) that exists in any state of the page.
  const classes = new Set<string>();
  const ids = new Set<string>();
  const tags = new Set<string>(["html", "body", "head", ":root"]);
  const attrNames = new Set<string>();
  const attrPairs = new Set<string>();
  const scan = (markup: string) => {
    for (const m of markup.matchAll(/<([a-zA-Z][\w-]*)/g)) tags.add(m[1].toLowerCase());
    for (const m of markup.matchAll(/\s([\w:.-]+)=("([^"]*)"|'([^']*)')/g)) {
      const name = m[1].toLowerCase();
      const value = decodeEntities(m[3] ?? m[4] ?? "");
      attrNames.add(name);
      if (name === "class") for (const c of value.split(/\s+/)) c && classes.add(c);
      else if (name === "id") ids.add(value);
      else if (value.length < 200) attrPairs.add(`${name}=${value}`);
    }
    for (const m of markup.matchAll(/\s([\w:.-]+)(?=[\s>/])/g)) attrNames.add(m[1].toLowerCase());
  };
  scan(html);
  const seenSnap = new Set<string>();
  for (const sn of states.snapshots) {
    if (seenSnap.has(sn.html)) continue;
    seenSnap.add(sn.html);
    scan(sn.html);
  }
  for (const a of states.attrs) {
    attrNames.add(a.name.toLowerCase());
    if (a.name === "class") for (const c of (a.value ?? "").split(/\s+/)) c && classes.add(c);
    else if (a.name === "id" && a.value) ids.add(a.value);
    else if (a.value !== null && a.value.length < 200) attrPairs.add(`${a.name.toLowerCase()}=${a.value}`);
  }

  const unescape = (t: string) => t.replace(/\\([0-9a-fA-F]{1,6}\s?)/g, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/\\(.)/g, "$1");
  /** Can this selector match something in some state? Every class/id/tag/attribute it requires must exist. */
  const possible = (sel: string): boolean => {
    const m = forMatching(sel);
    if (!m) return true;
    // Functional pseudo-classes (:not, :is, :where, :has, :nth-*): their contents aren't requirements.
    let core = m;
    for (let k = 0; k < 4; k++) core = core.replace(/(?<!\\):[\w-]+\((?:[^()]|\([^()]*\))*\)/g, "");
    // One left-to-right pass over class and id tokens: escapes belong to the token they're in, so the "\#" and "\("
    // inside a Tailwind name (.bg-\[\#111\], .bg-\[radial-gradient\(circle…\)\]) never read as an id or a tag.
    for (const t of core.matchAll(/([.#])((?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-])+)/g)) {
      if (t[1] === "." ? !classes.has(unescape(t[2])) : !ids.has(unescape(t[2]))) return false;
    }
    core = core.replace(/[.#](?:\\[0-9a-fA-F]{1,6}\s?|\\.|[\w-])+/g, " ");
    for (const t of core.matchAll(/\[\s*([\w:-]+)\s*(?:([~|^$*]?=)\s*("([^"]*)"|'([^']*)'|[^\]\s]+))?\s*(?:[is])?\s*\]/g)) {
      const name = t[1].toLowerCase();
      if (!attrNames.has(name)) return false;
      if (t[2] === "=") {
        const v = t[4] ?? t[5] ?? t[3];
        if (!attrPairs.has(`${name}=${v}`) && name !== "class" && name !== "id") return false;
      }
    }
    // Tag names: words at the start of a compound (after start/space/combinator).
    for (const t of core.matchAll(/(?:^|[\s>+~(])([a-zA-Z][\w-]*)/g)) {
      const tag = t[1].toLowerCase();
      if (!tags.has(tag) && !/^(from|to|and|or|not)$/.test(tag)) return false;
    }
    return true;
  };

  const nodes = parse(css);
  const used = new Set<string>();
  const collect = (list: Node[]) => {
    for (const n of list) {
      if (n.kind === "rule") {
        for (const sel of splitSelectors(n.prelude)) if (possible(sel)) used.add(sel);
      } else if (n.children) collect(n.children);
    }
  };
  collect(nodes);

  // Rebuild, keeping kept rules' original text.
  let rulesKept = 0;
  let rulesDropped = 0;
  const keptText: string[] = [];
  const emit = (list: Node[]): string => {
    let out = "";
    for (const n of list) {
      if (n.kind === "rule") {
        const keep = splitSelectors(n.prelude).filter((sel) => used.has(sel));
        if (!keep.length) {
          rulesDropped++;
          continue;
        }
        rulesKept++;
        const text = `${keep.join(",")}{${n.body}}`;
        keptText.push(text);
        out += text;
      } else if (n.children) {
        const inner = emit(n.children);
        if (inner) out += `${n.prelude}{${inner}}`;
      } else out += css.slice(n.start, n.end); // @keyframes / @font-face / @property / @import… decided below
    }
    return out;
  };
  let pruned = emit(nodes);

  // Second pass: drop @keyframes, @font-face and @property nobody uses.
  const usedText = keptText.join("\n") + states.snapshots.slice(0, 400).map((x) => x.html).join("\n") + html.slice(0, 2_000_000);
  const finalNodes = parse(pruned);
  pruned = "";
  for (const n of finalNodes) {
    if (n.kind === "at" && n.name.endsWith("keyframes")) {
      const name = n.prelude.replace(/^@[\w-]*keyframes\s+/i, "").trim().replace(/^["']|["']$/g, "");
      if (!new RegExp(`(^|[\\s,:;(])["']?${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["']?([\\s,;)!}]|$)`).test(usedText.replace(/@[\w-]*keyframes[^{]*\{/g, ""))) continue;
    }
    if (n.kind === "at" && n.name === "font-face") {
      const fam = n.body?.match(/font-family\s*:\s*["']?([^;"']+)["']?/i)?.[1]?.trim();
      if (fam && !usedText.includes(fam)) continue;
    }
    if (n.kind === "at" && n.name === "property") {
      const prop = n.prelude.replace(/^@property\s+/i, "").trim();
      if (!usedText.includes(prop.replace(/^@property\s+/, ""))) continue;
    }
    pruned += n.kind === "rule" ? `${n.prelude}{${n.body}}` : n.body === null ? `${n.prelude};` : `${n.prelude}{${n.body}}`;
  }
  return { css: pruned, before: css.length, after: pruned.length, rulesKept, rulesDropped };
}

/** Pulls every state the recordings put the page in out of a Doppel timeline. */
export function statesFromTimeline(timeline: unknown): PruneStates {
  const snapshots: PruneStates["snapshots"] = [];
  const attrs: PruneStates["attrs"] = [];
  const visitOps = (rootId: string, ops: unknown) => {
    for (const op of (ops as { op: string; id: string; html?: string; name?: string; value?: string | null }[]) ?? []) {
      if (op.op === "html" && op.html) snapshots.push({ rootId: op.id, html: op.html });
      if (op.op === "attr" && op.name) attrs.push({ id: op.id, name: op.name, value: op.value ?? null });
    }
    void rootId;
  };
  const snap = (rootId: string, s: unknown) => {
    const v = s as { html?: string; attrs?: Record<string, string> } | undefined;
    if (v?.html) snapshots.push({ rootId, html: v.html });
    for (const [name, value] of Object.entries(v?.attrs ?? {})) attrs.push({ id: rootId, name, value });
  };
  const t = timeline as { byWidth?: Record<string, { tracks?: unknown[]; interactions?: unknown[] }>; entrances?: unknown[] };
  for (const rec of Object.values(t.byWidth ?? {})) {
    for (const tr of (rec.tracks ?? []) as { rootId: string; kind?: string; baseline?: unknown; ops?: unknown; states?: { state: unknown }[] }[]) {
      if (tr.kind === "scroll") for (const st of tr.states ?? []) snap(tr.rootId, st.state);
      if (tr.kind === "layout") snap(tr.rootId, (tr as unknown as { state: unknown }).state);
      if (tr.kind) continue;
      snap(tr.rootId, tr.baseline);
      visitOps(tr.rootId, tr.ops);
    }
    for (const it of (rec.interactions ?? []) as { rootId: string; enter?: { ops: unknown }; leave?: { ops: unknown }; ops?: unknown; after?: unknown; close?: { ops: unknown; after: unknown } }[]) {
      visitOps(it.rootId, it.enter?.ops);
      visitOps(it.rootId, it.leave?.ops);
      visitOps(it.rootId, it.ops);
      snap(it.rootId, it.after);
      visitOps(it.rootId, it.close?.ops);
      snap(it.rootId, it.close?.after);
    }
  }
  for (const e of (t.entrances ?? []) as { rootId: string; initial?: unknown; before?: unknown; end?: unknown; ops?: unknown }[]) {
    snap(e.rootId, e.initial);
    snap(e.rootId, e.before);
    snap(e.rootId, e.end);
    visitOps(e.rootId, e.ops);
  }
  return { snapshots, attrs };
}
