// Turns a motion-spec.json into MOTION.md: what animates, when, for how long, with which curve, and the keyframes.

const ms = (v) => (typeof v === "number" ? `${Math.round(v)} ms` : v ?? "");
const cell = (v) => String(v ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function motionReport(spec, { title = "Motion", video, sheet } = {}) {
  if (!spec) return `# ${title}\n\nNo motion was recorded.\n`;
  const lines = [`# ${title}`, ""];
  lines.push("Recorded from the live page. Times are milliseconds from the start of the recorded moment.", "");
  if (video) lines.push(`- Video: \`${video}\``);
  if (sheet) lines.push(`- Contact sheet: \`${sheet}\``);
  if (spec.marks?.length) {
    lines.push("", "## Steps", "", ...spec.marks.map((m) => `- ${m.at} ms: ${m.name}`));
  }

  const named = spec.animations.filter((a) => a.type === "CSSAnimation");
  const transitions = spec.animations.filter((a) => a.type === "CSSTransition");
  const scripted = spec.animations.filter((a) => a.type !== "CSSAnimation" && a.type !== "CSSTransition");

  const table = (rows, withName) => [
    `| Starts | ${withName ? "Animation | " : "Property | "}Element | Duration | Delay | Easing | Repeats |`,
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows
      .sort((a, b) => a.times[0] - b.times[0])
      .map((a) =>
        `| ${a.times[0]} ms | ${cell(a.name)} | \`${cell(a.target)}\`${a.text ? ` (“${cell(a.text.slice(0, 30))}”)` : ""} | ${ms(a.duration)} | ${ms(a.delay)} | ${cell(a.cssTimingFunction ?? a.easing)} | ${a.iterations === Infinity ? "∞" : a.iterations ?? 1}${a.times.length > 1 ? ` ×${a.times.length}` : ""} |`,
      ),
  ];

  if (named.length) lines.push("", "## CSS animations", "", ...table(named, true));
  if (transitions.length) lines.push("", "## CSS transitions", "", ...table(transitions, false));
  if (scripted.length) {
    lines.push("", "## Script-driven animations (Web Animations API)", "", ...table(scripted, true));
    for (const a of scripted.slice(0, 20)) {
      if (a.keyframes?.length) lines.push("", `**${a.name ?? "animation"}** on \`${a.target}\``, "", "```json", JSON.stringify(a.keyframes, null, 2), "```");
    }
  }
  const rules = Object.entries(spec.keyframeRules ?? {});
  if (rules.length) {
    lines.push("", "## @keyframes", "");
    for (const [, css] of rules) lines.push("```css", css, "```", "");
  }
  if (spec.styleTrace?.length) {
    const byTarget = new Map();
    for (const s of spec.styleTrace) byTarget.set(s.target, [...(byTarget.get(s.target) ?? []), s]);
    lines.push("", "## Inline style changes (JavaScript-driven motion)", "", "First and last sample per element:", "");
    for (const [target, samples] of [...byTarget].slice(0, 25)) {
      const first = samples[0];
      const last = samples.at(-1);
      lines.push(`- \`${target}\`: ${samples.length} changes, ${first.at}–${last.at} ms`, `  - from \`${first.style}\``, `  - to \`${last.style}\``);
    }
  }
  return lines.join("\n") + "\n";
}
