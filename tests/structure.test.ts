import { describe, expect, it } from "vitest";
import { restructure } from "../mcp/structure";

type F = { path: string; content: string };
const comp = (name: string, body: string): F => ({ path: `components/generated/${name}.tsx`, content: `export function ${name}() {\n  return (\n    ${body}\n  );\n}\n` });
const li = (t: string) => `<li className="tag"><span>${t}</span></li>`;
const card = (t: string) => `<div className="card"><h3>${t}</h3><ul>${li(`${t} one`)}${li(`${t} two`)}${li(`${t} three`)}</ul></div>`;

function importsResolve(files: F[]) {
  const have = new Set(files.map((f) => f.path.replace(/\.tsx$/, "")));
  const missing: string[] = [];
  for (const f of files) for (const m of f.content.matchAll(/from "@\/(components\/generated\/[\w]+)"/g)) if (!have.has(m[1])) missing.push(`${f.path} -> ${m[1]}`);
  return missing;
}

describe("restructure", () => {
  it("never reuses an item component whose file was discarded (nested lists, across files)", () => {
    const files: F[] = [comp("Cards", `<section>${card("Alpha")}${card("Beta")}${card("Gamma")}</section>`), comp("Tags", `<ul>${li("x")}${li("y")}${li("z")}</ul>`)];
    restructure(files);
    expect(importsResolve(files)).toEqual([]);
    // Every component a data array is typed with exists, and its props have the fields the data uses.
    for (const f of files) {
      for (const m of f.content.matchAll(/const \w+: (\w+)Props\[\] = \[\n\s*\{ ([^}]*) \}/g)) {
        const item = files.find((g) => g.path === `components/generated/${m[1]}.tsx`)!;
        expect(item, m[1]).toBeTruthy();
        for (const field of m[2].split(/,\s*(?=\w+:)/).map((x) => x.split(":")[0].trim())) expect(item.content).toContain(`  ${field}:`);
      }
    }
  });

  it("shares one component between identical lists in different files", () => {
    const files: F[] = [comp("A", `<ul>${li("a")}${li("b")}${li("c")}</ul>`), comp("B", `<ul>${li("d")}${li("e")}${li("f")}</ul>`)];
    restructure(files);
    expect(files.map((f) => f.path).filter((p) => !/\/(A|B)\.tsx$/.test(p))).toHaveLength(1);
    expect(importsResolve(files)).toEqual([]);
  });
});
