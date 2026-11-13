import { describe, expect, it } from "vitest";
import { pruneCss } from "../mcp/prune-css";

const none = { snapshots: [], attrs: [] };
const keep = (css: string, html: string) => pruneCss(css, html, none).css;

describe("pruneCss", () => {
  it("keeps Tailwind arbitrary-value classes whose escapes look like ids or tags", () => {
    const html = `<div class="bg-[#111111] bg-[radial-gradient(circle,red_0%,transparent_100%)] scale-[0.5,0.6]"></div>`;
    const css = [
      ".bg-\\[\\#111111\\]{color:red}",
      ".bg-\\[radial-gradient\\(circle\\,red_0\\%\\,transparent_100\\%\\)\\]{color:blue}",
      ".scale-\\[0\\.5\\,0\\.6\\]{scale:.5}",
    ].join("");
    expect(keep(css, html)).toBe(css);
  });

  it("keeps variant classes whose names contain pseudo words (hover:, after:)", () => {
    const html = `<a class="hover:bg-x md:after:absolute last:after:hidden">x</a>`;
    const css = ".hover\\:bg-x:hover{color:red}@media (max-width:1023px){.md\\:after\\:absolute::after{position:absolute}}.last\\:after\\:hidden:last-child::after{display:none}";
    expect(keep(css, html)).toBe(css);
  });

  it("drops rules for classes, ids and tags the page never has", () => {
    const html = `<main id="app" class="a"><h1>t</h1></main>`;
    expect(keep(".a{x:1}.b{x:2}#app{x:3}#nope{x:4}h1,h2,table{margin:0}", html)).toBe(".a{x:1}#app{x:3}h1{margin:0}");
  });

  it("keeps rules for classes an element only gets during a recording", () => {
    const css = ".is-open{x:1}.never{x:2}";
    expect(pruneCss(css, `<div data-doppel-id="4"></div>`, { snapshots: [], attrs: [{ id: "4", name: "class", value: "is-open" }] }).css).toBe(".is-open{x:1}");
  });
});

describe("pruneCss attribute values", () => {
  it("decodes entities in class attributes (Tailwind [&_canvas]: variants)", () => {
    const css = ".\\[\\&_canvas\\]\\:\\!h-full canvas{height:100%!important}";
    expect(keep(css, `<div class="[&amp;_canvas]:!h-full"><canvas></canvas></div>`)).toBe(css);
  });
});

describe("pruneCss keyframes", () => {
  it("keeps @keyframes named in the last declaration of a minified rule", () => {
    const css = "@keyframes fade{0%{opacity:0}}.fade{animation:1s ease both fade}@keyframes unused{0%{opacity:0}}";
    expect(keep(css, `<div class="fade"></div>`)).toBe("@keyframes fade{0%{opacity:0}}.fade{animation:1s ease both fade}");
  });
});
