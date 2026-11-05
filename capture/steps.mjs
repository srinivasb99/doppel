// Interaction steps for flows and recordings. Targets are Playwright selectors: "text=Check", "role=button[name=/Continue/]",
// "css=.learn-blank", or plain CSS.

export const STEP_HELP = `Each step is an object with "do" and its fields:
  { "do": "click", "target": "text=Subtraction" }        click an element (Playwright selector or CSS)
  { "do": "press", "key": "Enter" }                       press a key (e.g. "3", "Enter", "Escape")
  { "do": "type", "target": "textarea", "text": "hi" }    type into a field
  { "do": "hover", "target": "css=.card" }                hover an element
  { "do": "scroll", "target": "text=Section complete" }   scroll an element into view (or { "do": "scroll", "y": 800 })
  { "do": "wait", "ms": 800 }                             wait a fixed time
  { "do": "waitFor", "target": "text=Nailed it" }         wait until an element appears (up to 15 s)
  { "do": "goto", "url": "https://…" }                    open another page in the same session
  { "do": "snapshot", "name": "after-check" }             save SingleFile HTML + screenshot of this moment (capture_flow)
Any step may add "snapshot": "name" to save a snapshot right after it runs.`;

export async function runStep(page, step) {
  const t = step.target;
  switch (step.do) {
    case "click":
      await page.locator(t).first().click({ timeout: 15_000 });
      break;
    case "press":
      if (t) await page.locator(t).first().press(step.key, { timeout: 15_000 });
      else await page.keyboard.press(step.key);
      break;
    case "type":
      await page.locator(t).first().fill(step.text ?? "", { timeout: 15_000 });
      break;
    case "hover":
      await page.locator(t).first().hover({ timeout: 15_000 });
      break;
    case "scroll":
      if (t) await page.locator(t).first().scrollIntoViewIfNeeded({ timeout: 15_000 });
      else await page.mouse.wheel(0, step.y ?? 600);
      break;
    case "wait":
      await page.waitForTimeout(step.ms ?? 500);
      break;
    case "waitFor":
      await page.locator(t).first().waitFor({ state: "visible", timeout: step.ms ?? 15_000 });
      break;
    case "goto":
      await page.goto(step.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      break;
    case "snapshot":
    case "mark":
      break;
    default:
      throw new Error(`Unknown step "${step.do}"`);
  }
}

export const describeStep = (s) => [s.do, s.target ?? s.key ?? s.url ?? (s.ms != null ? `${s.ms}ms` : ""), s.text ? `"${s.text}"` : ""].filter(Boolean).join(" ");
