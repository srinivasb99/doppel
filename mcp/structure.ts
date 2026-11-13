/**
 * Turns generated section components into a real component structure, on the TypeScript syntax tree:
 *  - runs of 3+ sibling elements with the same structure (tags, classes, attribute names) become one component with
 *    typed props for whatever differs (text, href, src, alt, labels…) plus a data array rendered with .map()
 *  - components that are still too long are split into named subcomponents, largest children first
 * Text follows JSX's whitespace rules exactly, so what renders is unchanged. The compare gate checks that anyway.
 */
import ts from "typescript";

type GeneratedFile = { path: string; content: string | Uint8Array; binary?: boolean };

const MAX_LINES = 250;

/** Item components already written, by their exact source: identical items in different places share one component. */
const shared = new Map<string, { name: string; propsType: string }>();

const pascal = (s: string) =>
  s
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join("");
const camel = (s: string) => {
  const p = pascal(s);
  return p ? p[0].toLowerCase() + p.slice(1) : "value";
};

/** JSX's own rule for text between tags: trim each line, drop empty lines, join with single spaces. */
function jsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/);
  let last = -1;
  lines.forEach((l, i) => /[^ \t]/.test(l) && (last = i));
  let out = "";
  lines.forEach((line, i) => {
    let l = line.replace(/\t/g, " ");
    if (i !== 0) l = l.replace(/^[ ]+/, "");
    if (i !== lines.length - 1) l = l.replace(/[ ]+$/, "");
    if (l) {
      if (i !== last) l += " ";
      out += l;
    }
  });
  return out
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

type Slot = { kind: "attr" | "text" | "expr"; name: string; values: string[]; node: ts.Node };

const tagName = (el: ts.JsxElement | ts.JsxSelfClosingElement) => (ts.isJsxElement(el) ? el.openingElement.tagName : el.tagName).getText();
const attrsOf = (el: ts.JsxElement | ts.JsxSelfClosingElement) => (ts.isJsxElement(el) ? el.openingElement.attributes : el.attributes).properties;
const kids = (el: ts.JsxElement | ts.JsxSelfClosingElement) => (ts.isJsxElement(el) ? [...el.children].filter((c) => !(ts.isJsxText(c) && jsxText(c.getText()) === "")) : []);
const isEl = (n: ts.Node): n is ts.JsxElement | ts.JsxSelfClosingElement => ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n);

/** Structure fingerprint: tags, attribute names, and the exact className/style; text and other values may differ. */
function signature(n: ts.Node): string {
  if (ts.isJsxText(n)) return "T";
  if (ts.isJsxExpression(n)) return "E";
  if (!isEl(n)) return "?";
  const attrs = attrsOf(n)
    .map((a) => {
      if (ts.isJsxSpreadAttribute(a)) return `...${a.getText()}`;
      const name = a.name.getText();
      return ["className", "style", "key"].includes(name) || name.startsWith("data-doppel") ? `${name}=${a.initializer?.getText() ?? ""}` : name;
    })
    .sort()
    .join(",");
  return `<${tagName(n)} ${attrs}>${kids(n).map(signature).join("")}</>`;
}

/** Collects, across parallel items, every place a value differs (attribute values, text, expressions). */
function diffSlots(items: (ts.JsxElement | ts.JsxSelfClosingElement)[]): Slot[] | null {
  const slots: Slot[] = [];
  const walk = (nodes: ts.Node[]) => {
    const first = nodes[0];
    if (ts.isJsxText(first)) {
      const vals = nodes.map((n) => jsxText(n.getText()));
      if (new Set(vals).size > 1) slots.push({ kind: "text", name: "", values: vals.map((v) => JSON.stringify(v)), node: first });
      return;
    }
    if (ts.isJsxExpression(first)) {
      const vals = nodes.map((n) => (n as ts.JsxExpression).expression?.getText() ?? "undefined");
      if (new Set(vals).size > 1) slots.push({ kind: "expr", name: "", values: vals, node: first });
      return;
    }
    if (!isEl(first)) return;
    const els = nodes as (ts.JsxElement | ts.JsxSelfClosingElement)[];
    const attrLists = els.map((e) => attrsOf(e).filter(ts.isJsxAttribute));
    attrLists[0].forEach((a, ai) => {
      const name = a.name.getText();
      if (["className", "style", "key"].includes(name)) return;
      const vals = attrLists.map((l) => {
        const x = l.find((y) => y.name.getText() === name) ?? l[ai];
        const init = x?.initializer;
        if (!init) return "true";
        if (ts.isStringLiteral(init)) return JSON.stringify(init.text);
        if (ts.isJsxExpression(init)) return init.expression?.getText() ?? "undefined";
        return init.getText(); // a JSX element as an attribute value
      });
      if (new Set(vals).size > 1) slots.push({ kind: "attr", name, values: vals, node: a });
    });
    const childLists = els.map(kids);
    if (new Set(childLists.map((c) => c.length)).size > 1) throw new Error("shape");
    childLists[0].forEach((_, ci) => walk(childLists.map((c) => c[ci])));
  };
  try {
    walk(items);
  } catch {
    return null;
  }
  return slots;
}

/** A readable name for a repeated item, from its classes or tag ("TZTsQG_item" → "Item", li → "ListItem"). */
function itemName(el: ts.JsxElement | ts.JsxSelfClosingElement, parentName: string): string {
  const cls = attrsOf(el).find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === "className");
  const raw = cls?.initializer && ts.isJsxExpression(cls.initializer) ? cls.initializer.expression?.getText().replace(/^["'`]|["'`]$/g, "") : cls?.initializer && ts.isStringLiteral(cls.initializer) ? cls.initializer.text : "";
  const token = (raw ?? "")
    .split(/\s+/)
    .map((t) => t.replace(/^[A-Za-z0-9]{4,8}_/, "").replace(/__[\w-]+$/, ""))
    .find(
      (t) =>
        /^[a-z][a-z-]{2,24}$/i.test(t) &&
        !/^(flex|grid|block|inline|relative|absolute|fixed|sticky|hidden|group|peer|container|wrapper|inner|root|row|col|contents|truncate|underline|uppercase|lowercase|capitalize|italic|antialiased)$/i.test(t) &&
        !/^(text|bg|border|rounded|p[xytrbl]?|m[xytrbl]?|w|h|min|max|size|flex|grid|gap|items|justify|font|leading|tracking|shadow|opacity|z|top|left|right|bottom|inset|overflow|cursor|select|transition|duration|ease|delay|animate|translate|scale|rotate|skew|origin|space|divide|ring|outline|fill|stroke|object|aspect|col|row|order|self|place|content|list|decoration|whitespace|break|sr|not|data|aria|dark|sm|md|lg|xl|2xl|hover|focus|active|disabled|first|last|odd|even|backdrop|blur|filter|mix|pointer|touch|will|basis|grow|shrink|line|clamp|align|vertical|indent|from|via|to)(-|$)/i.test(t),
    );
  const tag = tagName(el);
  const text = el.getText();
  const roleBase = tag === "a" ? "Link" : tag === "button" ? "Button" : tag === "img" ? "Image" : /<h[1-6]\b/.test(text) ? "Card" : tag === "li" ? "Item" : /<img\b/.test(text) ? "Tile" : "Item";
  const base = token ? pascal(token) : roleBase;
  // Named for the section and what it is (UnmatchedProductivityCard, NavLink), not Section + Item.
  const owner = parentName.replace(/(Section|Content|Part)\d*$/, "");
  if (tag === "a" && /^(SiteHeader|Navigation|Nav)/.test(parentName)) return "NavLink";
  if (tag === "a" && /^SiteFooter/.test(parentName)) return "FooterLink";
  return `${owner}${base}`.replace(/^(\d)/, "C$1");
}

/** Names props from what they are: href, imageSrc, title, description, label… */
function nameSlots(slots: Slot[]) {
  const used = new Set<string>();
  for (const s of slots) {
    let base: string;
    if (s.kind === "attr") base = camel(s.name === "src" ? "image src" : s.name === "alt" ? "image alt" : s.name.replace(/^aria-/, ""));
    else {
      const parent = s.node.parent && isEl(s.node.parent) ? tagName(s.node.parent) : "";
      base = /^h[1-6]$/.test(parent) ? "title" : parent === "p" ? "description" : parent === "a" || parent === "button" ? "label" : "text";
    }
    let n = base;
    for (let i = 2; used.has(n); i++) n = `${base}${i}`;
    used.add(n);
    s.name = n;
  }
}

/** Rewrites one file: extracts repeated items. Returns extra component files. */
function extractLists(file: GeneratedFile, compName: string, used: Set<string>): GeneratedFile[] {
  const src = file.content as string;
  const sf = ts.createSourceFile(file.path, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // Each extraction carries its own edit, file, import and data array, so a skipped (nested) one leaves nothing behind.
  const found: { start: number; end: number; name: string; propsType: string; typeKey: string; body: string; fields: string; slots: Slot[]; count: number; indent: string }[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const children = [...node.children];
      // Find runs of same-signature elements, allowing only ignorable whitespace text between them.
      let i = 0;
      while (i < children.length) {
        const c = children[i];
        if (!isEl(c)) {
          i++;
          continue;
        }
        const sig = signature(c);
        const run: (ts.JsxElement | ts.JsxSelfClosingElement)[] = [c];
        let j = i + 1;
        while (j < children.length) {
          const n = children[j];
          if (ts.isJsxText(n) && jsxText(n.getText()) === "") {
            j++;
            continue;
          }
          if (isEl(n) && signature(n) === sig) {
            run.push(n);
            j++;
            continue;
          }
          break;
        }
        const slots = run.length >= 3 ? diffSlots(run) : null;
        if (slots && slots.length >= 1 && slots.length <= 12) {
          nameSlots(slots);
          let name = itemName(c, compName);
          for (let k = 2; used.has(name); k++) name = `${itemName(c, compName)}${k}`;
          used.add(name);
          // Item component: the first item with each differing value replaced by its prop.
          const tpl = run[0];
          const repl = slots
            .map((s) => {
              const n = s.node;
              if (s.kind === "attr") return { start: n.getStart(sf), end: n.getEnd(), text: `${(n as ts.JsxAttribute).name.getText()}={${s.name}}` };
              return { start: n.getStart(sf), end: n.getEnd(), text: `{${s.name}}` };
            })
            .filter((r) => r.start >= tpl.getStart(sf) && r.end <= tpl.getEnd())
            .sort((a, b) => b.start - a.start);
          let body = src.slice(tpl.getStart(sf), tpl.getEnd());
          for (const r of repl) body = body.slice(0, r.start - tpl.getStart(sf)) + r.text + body.slice(r.end - tpl.getStart(sf));
          let propsType = `${name}Props`;
          const typeOf = (vals: string[]) =>
            vals.every((v) => /^"/.test(v)) ? "string" : vals.every((v) => /^-?\d+(\.\d+)?$/.test(v)) ? "number" : vals.every((v) => v === "true" || v === "false") ? "boolean" : vals.every((v) => /^("|-?\d)/.test(v)) ? "string | number" : "React.ReactNode";
          const fields = slots.map((s) => `  ${s.name}: ${s.kind === "text" ? "string" : typeOf(s.values)};`).join("\n");
          const typeKey = `${body}|${fields}`;
          const indent = " ".repeat(Math.max(0, c.getStart(sf) - src.lastIndexOf("\n", c.getStart(sf)) - 1));
          // Names are settled after we know which extractions are kept (see below).
          found.push({ start: c.getStart(sf), end: run.at(-1)!.getEnd(), name, propsType, typeKey, body, fields, slots, count: run.length, indent });
          i = j;
          continue;
        }
        i++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!found.length) return [];
  // Outer extractions win; anything nested inside one is left as part of that item.
  found.sort((a, b) => a.start - b.start);
  const kept: typeof found = [];
  for (const e of found) if (!kept.some((k) => e.start >= k.start && e.end <= k.end)) kept.push(e);
  for (const e of found) if (!kept.includes(e)) used.delete(e.name);
  // Identical items (same markup, same fields and types) share one component, across files too. Only kept
  // extractions register, so a reused name always has its file.
  const newFiles: GeneratedFile[] = [];
  const built = kept.map((e) => {
    const reuse = shared.get(e.typeKey);
    let { name, propsType } = e;
    if (reuse) {
      used.delete(name);
      ({ name, propsType } = reuse);
    } else {
      shared.set(e.typeKey, { name, propsType });
      newFiles.push({
        path: `components/generated/${name}.tsx`,
        content: `import type React from "react";\n\nexport type ${propsType} = {\n${e.fields}\n};\n\nexport function ${name}({ ${e.slots.map((x) => x.name).join(", ")} }: ${propsType}) {\n  return (\n    ${e.body.replace(/\n/g, "\n  ")}\n  );\n}\n`,
      });
    }
    const listName = `${camel(name.replace(compName, "") || name)}s`.replace(/ss$/, "sList");
    let dataName = listName;
    for (let k = 2; used.has(dataName); k++) dataName = `${listName}${k}`;
    used.add(dataName);
    return {
      ...e,
      imp: `import { ${name}, type ${propsType} } from "@/components/generated/${name}";`,
      decl: `const ${dataName}: ${propsType}[] = [\n${Array.from({ length: e.count }, (_, k) => `  { ${e.slots.map((x) => `${x.name}: ${x.values[k]}`).join(", ")} },`).join("\n")}\n];`,
      text: `{${dataName}.map((item, i) => (\n${e.indent}  <${name} key={i} {...item} />\n${e.indent}))}`,
    };
  });
  let out = src;
  for (const e of [...built].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  // Data arrays go above the component, imports at the top.
  const fnAt = out.search(/export (default )?function /);
  out = `${[...new Set(built.map((k) => k.imp))].join("\n")}\n${out.slice(0, fnAt)}${built.map((k) => k.decl).join("\n\n")}\n\n${out.slice(fnAt)}`;
  file.content = out;
  return newFiles;
}

/** A short name for a part of a component: its heading (three words at most), else its label, else Parent + kind. */
function partName(text: string, kind: string, parent: string): string {
  const heading = text.match(/<h[1-6][^>]*>\s*([^<{]{3,120})/)?.[1] ?? text.match(/aria-label=\{"([^"]{3,60})"\}/)?.[1] ?? "";
  // First sentence, up to four words, no trailing filler: "Knowledge at Your Fingertip" → KnowledgeAtYourFingertip.
  const words = heading.split(/[.!?:|–—]\s/)[0].split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).slice(0, 4);
  while (words.length > 1 && /^(a|an|the|and|or|for|of|to|in|on|at|with|your|our|my|by|from|is|are)$/i.test(words.at(-1)!)) words.pop();
  const name = pascal(words.join(" "));
  return name && /^[A-Z]/.test(name) ? name : `${parent.replace(/(Section|Content|Part)\d*$/, "")}${kind === "Section" ? "Content" : kind}`;
}

/** Splits a component that's still too long: its largest direct child subtrees become named components. */
function splitLarge(file: GeneratedFile, compName: string, used: Set<string>, depth = 0): GeneratedFile[] {
  const src = file.content as string;
  if (src.split("\n").length <= MAX_LINES || depth > 3) return [];
  const sf = ts.createSourceFile(file.path, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // The JSX the component returns.
  let root: ts.JsxElement | null = null;
  const find = (n: ts.Node) => {
    if (!root && ts.isJsxElement(n)) root = n;
    else ts.forEachChild(n, find);
  };
  find(sf);
  if (!root) return [];
  // Descend through single-child wrappers.
  let host: ts.JsxElement = root;
  for (let g = 0; g < 6; g++) {
    const k = kids(host).filter(isEl);
    if (k.length === 1 && ts.isJsxElement(k[0])) host = k[0];
    else break;
  }
  const lines = (n: ts.Node) => src.slice(n.getStart(sf), n.getEnd()).split("\n").length;
  const candidates = kids(host)
    .filter((n): n is ts.JsxElement => ts.isJsxElement(n) && lines(n) >= 25)
    .sort((a, b) => lines(b) - lines(a));
  if (!candidates.length) return chunk(file, host, sf, src, compName, used, depth);
  const extra: GeneratedFile[] = [];
  const edits: { start: number; end: number; text: string }[] = [];
  const imports: string[] = [];
  let total = src.split("\n").length;
  // Data arrays declared in this file: name → full declaration text.
  const decls = new Map([...src.matchAll(/^const (\w+)(?::[^=]+)? = \[[\s\S]*?^\];\n?/gm)].map((m) => [m[1], m[0]]));
  const moved = new Set<string>();
  for (const c of candidates) {
    if (total <= MAX_LINES) break;
    const text = src.slice(c.getStart(sf), c.getEnd());
    // Data the subtree uses travels with it, unless the rest of this component uses it too.
    const rest = src.slice(0, c.getStart(sf)) + src.slice(c.getEnd());
    const needs = [...decls.keys()].filter((n) => new RegExp(`\\b${n}\\b`).test(text));
    if (needs.some((n) => new RegExp(`\\b${n}\\.map\\b`).test(rest.replace(decls.get(n)!, "")))) continue;
    const tag = tagName(c);
    let name = partName(text, tag === "div" ? "Block" : pascal(tag), compName);
    const baseName = name;
    for (let k = 2; used.has(name); k++) name = `${baseName}${k}`;
    used.add(name);
    const itemImports = [...src.matchAll(/^import \{ (\w+)(?:, type \w+)? \} from "(@\/components\/generated\/\w+)";$/gm)].filter((m) => new RegExp(`<${m[1]}\\b`).test(text)).map((m) => m[0]);
    const data = needs.map((n) => decls.get(n)!).join("\n");
    needs.forEach((n) => moved.add(n));
    const sub: GeneratedFile = { path: `components/generated/${name}.tsx`, content: `${itemImports.join("\n")}${itemImports.length ? "\n\n" : ""}${data}${data ? "\n" : ""}export function ${name}() {\n  return (\n    ${text}\n  );\n}\n` };
    extra.push(sub, ...splitLarge(sub, name, used, depth + 1));
    imports.push(`import { ${name} } from "@/components/generated/${name}";`);
    edits.push({ start: c.getStart(sf), end: c.getEnd(), text: `<${name} />` });
    total -= lines(c) - 1;
  }
  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  for (const n of moved) out = out.replace(decls.get(n)!, "");
  file.content = `${imports.join("\n")}\n${out}`;
  // Still too long (many small children rather than a few big ones): group them.
  if ((file.content as string).split("\n").length > MAX_LINES) extra.push(...splitLarge(file, compName, used, depth + 1));
  return extra;
}

/**
 * Groups consecutive children into parts of about half the size limit. Each part returns a fragment, so no DOM
 * element is added or removed: what renders is identical.
 */
function chunk(file: GeneratedFile, host: ts.JsxElement, sf: ts.SourceFile, src: string, compName: string, used: Set<string>, depth: number): GeneratedFile[] {
  const children = [...host.children].filter((c) => !(ts.isJsxText(c) && jsxText(c.getText()) === ""));
  if (children.length < 2 || children.some((c) => ts.isJsxText(c))) return []; // loose text between parts: leave it
  const decls = new Map([...src.matchAll(/^const (\w+)(?::[^=]+)? = \[[\s\S]*?^\];\n?/gm)].map((m) => [m[1], m[0]]));
  const groups: ts.JsxChild[][] = [[]];
  let size = 0;
  for (const c of children) {
    const n = src.slice(c.getStart(sf), c.getEnd()).split("\n").length;
    if (size + n > MAX_LINES / 2 && groups.at(-1)!.length) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1)!.push(c);
    size += n;
  }
  if (groups.length < 2) return [];
  const extra: GeneratedFile[] = [];
  const edits: { start: number; end: number; text: string }[] = [];
  const imports: string[] = [];
  const moved = new Set<string>();
  for (const g of groups) {
    const start = g[0].getStart(sf);
    const end = g.at(-1)!.getEnd();
    const text = src.slice(start, end);
    const rest = src.slice(0, start) + src.slice(end);
    const needs = [...decls.keys()].filter((n) => new RegExp(`\\b${n}\\b`).test(text));
    if (needs.some((n) => new RegExp(`\\b${n}\\.map\\b`).test(rest.replace(decls.get(n)!, "")))) continue;
    let name = partName(text, "Part", compName);
    const baseName = name;
    for (let k = 2; used.has(name); k++) name = `${baseName}${k}`;
    used.add(name);
    const itemImports = [...src.matchAll(/^import \{ (\w+)(?:, type \w+)? \} from "(@\/components\/generated\/\w+)";$/gm)].filter((m) => new RegExp(`<${m[1]}\\b`).test(text)).map((m) => m[0]);
    const data = needs.map((n) => decls.get(n)!).join("\n");
    needs.forEach((n) => moved.add(n));
    const sub: GeneratedFile = { path: `components/generated/${name}.tsx`, content: `${itemImports.join("\n")}${itemImports.length ? "\n\n" : ""}${data}${data ? "\n" : ""}export function ${name}() {\n  return (\n    <>\n      ${text}\n    </>\n  );\n}\n` };
    extra.push(sub, ...splitLarge(sub, name, used, depth + 1));
    imports.push(`import { ${name} } from "@/components/generated/${name}";`);
    edits.push({ start, end, text: `<${name} />` });
  }
  let out = src;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  for (const n of moved) out = out.replace(decls.get(n)!, "");
  file.content = `${imports.join("\n")}\n${out}`;
  return extra;
}

/** Restructures every generated section component. Returns a summary. */
export function restructure(files: GeneratedFile[]): { lists: number; splits: number; components: number } {
  shared.clear();
  const used = new Set(files.filter((f) => f.path.startsWith("components/generated/")).map((f) => f.path.replace(/^.*\/|\.tsx$/g, "")));
  let lists = 0;
  let splits = 0;
  const targets = files.filter((f) => typeof f.content === "string" && (f.path.startsWith("components/generated/") || f.path === "app/page.tsx") && f.path.endsWith(".tsx"));
  for (const f of targets) {
    const comp = f.path === "app/page.tsx" ? "Page" : f.path.replace(/^.*\/|\.tsx$/g, "");
    const sharedBefore = new Map(shared);
    try {
      const before = f.content;
      const items = extractLists(f, comp, used);
      lists += items.length;
      files.push(...items);
      const parts = splitLarge(f, comp, used);
      splits += parts.length;
      files.push(...parts);
      // Parse check: if anything we wrote doesn't parse, put the original back.
      const bad = [f, ...items, ...parts].some((g) => (ts.createSourceFile(g.path, g.content as string, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX) as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length);
      if (bad) {
        f.content = before;
        for (const g of [...items, ...parts]) files.splice(files.indexOf(g), 1);
        lists -= items.length;
        splits -= parts.length;
        shared.clear();
        for (const [k, v] of sharedBefore) shared.set(k, v);
      }
    } catch {
      /* leave this file as generated */
      shared.clear();
      for (const [k, v] of sharedBefore) shared.set(k, v);
    }
  }
  return { lists, splits, components: files.filter((f) => f.path.startsWith("components/generated/")).length };
}
