import { describe, expect, it } from "vitest";
import { hoistCssAtRules, htmlToJsxComponent, inferComponentName, toComponentName } from "@/lib/converter";
import { convert, env, file, fixture, jsx } from "./helpers";

describe("whitespace", () => {
  it("keeps spaces between inline elements and text", () => {
    const out = jsx("<p>Hello <strong>world</strong>, see <a href='#'>this</a> now.</p>");
    expect(out).toContain('Hello{" "}');
    expect(out).toContain(', see{" "}');
    expect(out).toContain('{" "}now.');
  });

  it("keeps whitespace-only separators between inline siblings but not block ones", () => {
    expect(jsx("<p><span>a</span> <span>b</span></p>")).toContain('{" "}');
    expect(jsx("<div>\n  <div>a</div>\n  <div>b</div>\n</div>")).not.toContain('{" "}');
  });

  it("preserves <pre> content exactly", () => {
    const out = jsx("<pre><code>a\n  b\n</code></pre>");
    expect(out).toContain('{"a\\n  b\\n"}');
  });

  it("escapes JSX-significant characters in text", () => {
    expect(jsx("<p>{x} &lt;y&gt; &amp;</p>")).toContain("&#123;x&#125; &lt;y&gt; &amp;");
  });
});

describe("attributes", () => {
  it("maps HTML attributes to React props", () => {
    const out = jsx('<label for="a" class="c" tabindex="-1" accesskey="k">x</label>');
    expect(out).toContain('htmlFor={"a"}');
    expect(out).toContain('className={"c"}');
    expect(out).toContain("tabIndex={-1}");
    expect(out).toContain('accessKey={"k"}');
  });

  it("makes form fields uncontrolled so they stay editable", () => {
    const out = jsx(
      '<form><input value="v"><input type="checkbox" checked><input type="hidden" value="h">' +
        '<select><option value="a">A</option><option value="b" selected>B</option></select>' +
        '<textarea>t\nu</textarea></form>',
    );
    expect(out).toContain('defaultValue={"v"}');
    expect(out).toContain("defaultChecked");
    expect(out).toContain('value={"h"}');
    expect(out).toContain('defaultValue={"b"}');
    expect(out).not.toMatch(/<option[^>]*selected/);
    expect(out).toContain('<textarea defaultValue={"t\\nu"} />');
  });

  it("drops invalid attribute names and inline handlers, keeps dashed custom attributes", () => {
    const result = htmlToJsxComponent('<div @click="x" :class="y" onclick="z()" hx-get="/a" x-data="{}">a</div>', {}, env);
    expect(result.tsx).not.toContain("@click");
    expect(result.tsx).not.toContain(":class");
    expect(result.tsx).not.toContain("onclick");
    // Not in React's types, so they go through a spread (still rendered verbatim by React).
    expect(result.tsx).toContain('{...{"hx-get":"/a","x-data":"{}"}}');
    expect(result.warnings.join("\n")).toMatch(/@click/);
  });

  it("removes javascript: URLs", () => {
    expect(jsx('<a href="javascript:void(0)">x</a>')).toContain("<a>x</a>");
  });

  it("camelCases SVG attributes and tags but preserves parser-cased ones", () => {
    const out = jsx('<svg viewBox="0 0 1 1"><clipPath id="c"><path stroke-width="2" xlink:href="#a"/></clipPath></svg>');
    expect(out).toContain('viewBox={"0 0 1 1"}');
    expect(out).toContain("<clipPath");
    expect(out).toContain('strokeWidth={"2"}');
  });

  it("drops invalid enumerated values", () => {
    expect(jsx('<img src="a.png" loading="sometimes" alt="">')).not.toContain("loading");
    expect(jsx('<img src="a.png" loading="LAZY" alt="">')).toContain('loading={"lazy"}');
  });
});

describe("typing", () => {
  it("spreads DOM attributes React's types reject and declares custom elements", () => {
    const result = htmlToJsxComponent('<div width="10" xmlns="x"><my-el some-prop="1"></my-el><font color="red">a</font></div>', {}, env);
    expect(result.tsx).toContain('{...{"width":"10","xmlns":"x"}}');
    expect(result.tsx).toContain('<my-el some-prop={"1"} />');
    expect(result.declarations).toContain('"my-el": HydrateLooseElement;');
    expect(result.declarations).toContain('"font": HydrateLooseElement;');
  });

  it("emits numbers for numeric props on HTML and SVG", () => {
    expect(jsx('<svg><g tabindex="-1"></g></svg>')).toContain("tabIndex={-1}");
    expect(jsx('<table><tbody><tr><td colspan="2">x</td></tr></tbody></table>')).toContain("colSpan={2}");
  });
});

describe("inline styles", () => {
  it("converts to a typed style object with vendor prefixes and custom properties", () => {
    const out = jsx('<div style="color: red; -webkit-transform: none; -ms-flex: 1; --x: 1px; background: url(\'a;b.png\')">a</div>');
    expect(out).toContain('color: "red"');
    expect(out).toContain('WebkitTransform: "none"');
    expect(out).toContain('msFlex: "1"');
    expect(out).toContain('"--x": "1px"');
    expect(out).toContain("background: \"url('a;b.png')\"");
    expect(out).toContain("as React.CSSProperties");
  });
});

describe("css", () => {
  it("hoists @import above other rules and drops @charset", () => {
    const css = hoistCssAtRules('@charset "utf-8";\na{}\n@import url("x.css");\n@import "y.css" screen;');
    expect(css.startsWith('@import url("x.css");\n@import "y.css" screen;')).toBe(true);
    expect(css).not.toContain("@charset");
  });

  it("resolves relative URLs only for resources when a baseUrl is given", async () => {
    const project = await convert(fixture("kitchen-sink.html"), { baseUrl: "https://acme.test/blog/post" });
    const hero = file(project, "components/generated/Hero.tsx");
    expect(hero).toContain('src={"https://acme.test/blog/img/hero.png"}');
    expect(hero).toContain("https://acme.test/blog/img/hero@2x.png 2x");
    expect(file(project, "components/generated/SiteHeader.tsx")).toContain('href={"/pricing"}');
    expect(file(project, "public/hydrate-capture.css")).toContain('url("https://acme.test/blog/img/logo.svg")');
    expect(file(project, "app/layout.tsx")).toContain('href={"https://acme.test/css/site.css"}');
    expect(file(project, "app/layout.tsx")).toContain('metadataBase: new URL("https://acme.test")');
  });
});

describe("project generation", () => {
  it("extracts head metadata into Next metadata", async () => {
    const layout = file(await convert(fixture("kitchen-sink.html")), "app/layout.tsx");
    expect(layout).toContain('"title": "Acme — Ship faster"');
    expect(layout).toContain('"description": "Acme helps teams ship faster."');
    expect(layout).toContain('"canonical": "https://acme.test/"');
    expect(layout).toContain('"card": "summary_large_image"');
    expect(layout).toContain('themeColor: "#0f172a"');
    expect(layout).toMatch(/"icon": \[\s*"\/assets\/\d+-icon\.png"/);
    expect(layout).toContain("suppressHydrationWarning");
  });

  it("names section components semantically and uniquely", async () => {
    const project = await convert(fixture("kitchen-sink.html"));
    const names = project.files.filter((f) => f.path.startsWith("components/generated/")).map((f) => f.path.split("/").pop());
    expect(names).toEqual(["SiteHeader.tsx", "Hero.tsx", "FeaturesSection.tsx", "ContactForm.tsx", "SiteFooter.tsx"]);
    const page = file(project, "app/page.tsx");
    expect(page).toContain('import { Hero } from "@/components/generated/Hero";');
    expect(page).toContain('<div id={"__next"}>');
  });

  it("renders JSON-LD safely and replays other scripts", async () => {
    const page = file(await convert(fixture("kitchen-sink.html")), "app/page.tsx");
    expect(page).toContain('"@type": "Organization"');
    expect(page).toContain('replace(/</g, "\\\\u003c")');
    expect(page).toContain("<HydrateRuntime scripts={capturedScripts} />");
  });

  it("drops scripts entirely with removeScripts", async () => {
    const project = await convert(fixture("kitchen-sink.html"), { removeScripts: true });
    expect(project.files.some((f) => f.path.includes("hydrate-scripts"))).toBe(false);
    expect(file(project, "app/page.tsx")).not.toContain("HydrateRuntime");
  });

  it("extracts data: URIs to public/assets and reports warnings", async () => {
    const project = await convert(fixture("kitchen-sink.html"));
    expect(project.stats.dataUriCount).toBeGreaterThanOrEqual(2);
    expect(file(project, "public/hydrate-capture.css")).toMatch(/url\("\/assets\/\d+-css\.gif"\)/);
    expect(project.warnings.join("\n")).toMatch(/Inline event handlers/);
    expect(file(project, "CONVERSION_REPORT.md")).toContain("## Needs review");
  });

  it("pins dependency versions instead of 'latest'", async () => {
    const pkg = JSON.parse(file(await convert("<p>x</p>"), "package.json"));
    expect(Object.values({ ...pkg.dependencies, ...pkg.devDependencies }).every((v) => v !== "latest")).toBe(true);
  });

  it("handles an empty body", async () => {
    expect(file(await convert(""), "app/page.tsx")).toContain("<main />");
  });
});

describe("naming helpers", () => {
  it("builds safe PascalCase identifiers", () => {
    expect(toComponentName("our pricing-plans!")).toBe("OurPricingPlans");
    expect(toComponentName("123")).toBe("");
    expect(toComponentName("Café menu")).toBe("CafeMenu");
  });

  it("infers names from landmarks, labels, ids and headings", () => {
    const doc = env.parseHtml('<nav aria-label="Footer links"></nav><section id="pricing"></section><div><h2>Our team</h2></div>');
    const [nav, section, div] = [...doc.body.children];
    expect(inferComponentName(nav, 1)).toBe("FooterLinksNavigation");
    expect(inferComponentName(section, 2)).toBe("PricingSection");
    expect(inferComponentName(div, 3)).toBe("OurTeamSection");
  });
});
