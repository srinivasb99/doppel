// doppel_login: signs Doppel's own browser in to a site and keeps that login in a per-site profile, so later
// captures of pages behind the login just work.
//
// It drives a real (headed) browser window. Whatever the site asks for, Doppel handles or hands to the user:
//   username / password (one page or identifier-first) → asked once on a local Doppel page, typed into the site
//   two-factor codes (SMS, email, authenticator)        → TOTP from a saved key, or asked on the Doppel page
//   "approve on your phone", magic links, passkeys, SSO account pickers, CAPTCHAs → the user finishes in the window
// Doppel notices on its own when the user is in. Credentials go from the local page to the browser and nowhere
// else; with "remember" they are stored in the macOS Keychain for silent re-logins.
import { chromium } from "playwright-core";
import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { siteKey, siteProfileDir } from "./profile.mjs";
import { browserLaunchOptions, LoginRequiredError } from "./session.mjs";
import { startPrompt } from "./login-prompt.mjs";
import { getCredentials, keychainAvailable, maskAccount, parseTotp, saveCredentials, totpCode, totpSecondsLeft, updateRegistry } from "./vault.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens a URL in the user's default browser. */
export function openExternally(url) {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((resolve) => execFile(cmd, args, () => resolve()));
}
const LOGIN_PATH = /\/(log-?in|sign-?in|signin|login|auth|sso|session|sessions|oauth|authorize|challenge|mfa|2fa|two-factor|verify|verification|identifier|password|u\/login|account\/login)(\/|\?|#|$|-)/i;
const LOGIN_HOST = /^(login|auth|accounts?|id|sso|signin|identity|secure)\./i;
const looksLikeLoginUrl = (u) => {
  try {
    const url = new URL(u);
    return LOGIN_PATH.test(url.pathname + url.search) || LOGIN_HOST.test(url.hostname);
  } catch {
    return false;
  }
};

/* ── what's on the page ─────────────────────────────────────────────────── */

/** Runs inside each frame: finds login fields, marks them with data-doppel-login, and describes the page. */
const SCAN = () => {
  const vis = (el) => {
    if (!el?.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const s = getComputedStyle(el);
    if (s.visibility === "hidden" || s.display === "none" || Number(s.opacity) < 0.05) return false;
    return !el.closest("[aria-hidden='true'], [inert]");
  };
  const text = (el) => (el?.innerText || el?.textContent || "").replace(/\s+/g, " ").trim();
  document.querySelectorAll("[data-doppel-login]").forEach((e) => e.removeAttribute("data-doppel-login"));
  const labelOf = (el) => {
    const byFor = el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    const by = el.getAttribute("aria-labelledby");
    const labelled = by && by.split(/\s+/).map((id) => text(document.getElementById(id))).join(" ");
    return (el.getAttribute("aria-label") || labelled || (byFor && text(byFor)) || text(el.closest("label")) || el.getAttribute("placeholder") || "").slice(0, 60);
  };
  const attrs = (el) => [el.name, el.id, el.getAttribute("autocomplete"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("data-testid"), labelOf(el)].join(" ").toLowerCase();

  const inputs = [...document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=submit]):not([type=button]):not([type=file]):not([type=image]):not([type=range]):not([type=color])")].filter(
    (e) => vis(e) && !e.disabled && !e.readOnly,
  );
  const notCode = /zip|postal|promo|coupon|country|area.?code|discount|gift|referr|invite|search/;
  const otpRe = /one-time-code|\botp\b|totp|2fa|mfa|two.?factor|one.?time|verification|security.?code|auth.?code|passcode|\bpin\b|\bcode\b|digit/;
  const singles = inputs.filter((e) => e.maxLength === 1 && ["text", "tel", "number", "password", ""].includes(e.type));
  let otp = singles.length >= 4 && singles.length <= 8 ? singles : inputs.filter((e) => e.type !== "email" && otpRe.test(attrs(e)) && !notCode.test(attrs(e)) && !(e.type === "password" && !(e.maxLength > 0 && e.maxLength <= 10)));
  const pw = inputs.filter((e) => e.type === "password" && !otp.includes(e) && !/new-password/.test(e.autocomplete || ""));
  const newPw = inputs.filter((e) => e.type === "password" && /new-password/.test(e.autocomplete || ""));
  const userRe = /user|email|e-mail|login|identifier|account|phone|mobile|handle|\bid\b/;
  const user = inputs.filter(
    (e) => !pw.includes(e) && !otp.includes(e) && (e.type === "email" || /username|email|webauthn/.test(e.autocomplete || "") || (["text", "tel", ""].includes(e.type) && userRe.test(attrs(e)) && !/search/.test(attrs(e)))),
  );
  if (otp.length && pw.length === 0 && user.length === 0 && otp.length === 1 && !otpRe.test(attrs(otp[0]))) otp = [];

  const anchor = pw[0] || otp[0] || user[0];
  const scope = anchor?.closest("form") || document;
  const buttons = [...scope.querySelectorAll("button, input[type=submit], [role=button]")].filter((b) => vis(b) && !b.disabled);
  const thirdParty = /google|apple|microsoft|github|facebook|twitter|linkedin|sso|passkey|single sign|saml|okta|magic link|email me|send (me )?a? ?link|forgot|reset|create|sign ?up|register/i;
  const submitRe = /^(log ?in|sign ?in|continue|next|verify|submit|confirm|enter|go|proceed|done|send code|login|signin)\b/i;
  const label = (b) => text(b) || b.value || b.getAttribute("aria-label") || "";
  const submit =
    buttons.find((b) => (b.type === "submit" || b.getAttribute("type") === "submit") && !thirdParty.test(label(b))) ||
    buttons.find((b) => submitRe.test(label(b)) && !thirdParty.test(label(b)));

  const body = text(document.body).slice(0, 5000);
  const frames = [...document.querySelectorAll("iframe")].filter(vis);
  const captcha =
    frames.some((f) => /recaptcha\/(api2|enterprise)\/(anchor|bframe)|hcaptcha|challenges\.cloudflare|turnstile|arkoselabs|funcaptcha|geetest|captcha-delivery|perimeterx/i.test(f.src || "")) ||
    !!document.querySelector("#challenge-form, #cf-challenge-running, .cf-turnstile, #px-captcha") ||
    /verify (that )?you are (a )?human|are you a robot|press (and|&) hold|checking your browser|complete the security check/i.test(body);
  const errorText = [...document.querySelectorAll("[role=alert], [aria-live=assertive], [aria-live=polite], [aria-invalid=true] ~ *, .error, .errors, .error-message, [class*='error' i], [id*='error' i], [class*='danger' i], [class*='invalid' i]")]
    .filter(vis)
    .map(text)
    .filter((t) => t && t.length < 300)
    .find((t) => /incorrect|invalid|wrong|didn.?t match|does not match|try again|couldn.?t find|not recognized|doesn.?t exist|no account|expired|too many|locked|not valid|failed/i.test(t));
  const approveRe = /check your (phone|email|inbox|device|app|messages)|approve (the |this |your )?(sign|log|request)|we('ve| have)? sent (a|you|an)|tap (yes|approve|the number)|open the .{0,24}app|confirm (that )?it.?s you|magic link|sent .{0,30}link|use your passkey|security key|touch id|face id|waiting for (approval|confirmation)/i;
  const m = body.match(new RegExp(`[^.]{0,90}(${approveRe.source})[^.]{0,140}`, "i"));
  const clickable = [...document.querySelectorAll("a, button, [role=button], [role=link]")].filter(vis);
  const loginLink = clickable.find((a) => /^(log ?in|sign ?in|login|signin|member login|account login)$/i.test(text(a) || a.getAttribute("aria-label") || ""));
  const logout = clickable.some((a) => /^(log ?out|sign ?out|logout|signout)$/i.test(text(a))) || !!document.querySelector("[aria-label*='account menu' i], [aria-label*='profile' i] img, img[alt*='avatar' i], [data-testid*='avatar' i]");
  const iconLink = document.querySelector("link[rel~='icon'][href], link[rel='shortcut icon'][href], link[rel='apple-touch-icon'][href]");

  user[0]?.setAttribute("data-doppel-login", "user");
  pw[0]?.setAttribute("data-doppel-login", "password");
  otp.forEach((e, i) => e.setAttribute("data-doppel-login", `otp${i}`));
  submit?.setAttribute("data-doppel-login", "submit");
  loginLink?.setAttribute("data-doppel-login", "loginlink");

  // The site's own words about the code ("Enter the 6-digit code we sent to •••12"): the nearest container with real text.
  const ownText = (el) => {
    const c = el.cloneNode(true);
    c.querySelectorAll("button, [role=button], input, script, style, a").forEach((n) => n.remove());
    return text(c);
  };
  let otpBox = otp[0]?.parentElement;
  for (let i = 0; otpBox && i < 6 && ownText(otpBox).length < 25; i++) otpBox = otpBox.parentElement;
  return {
    url: location.href,
    title: document.title,
    user: user[0] ? { label: labelOf(user[0]), value: user[0].value } : null,
    password: pw[0] ? { label: labelOf(pw[0]), filled: !!pw[0].value } : null,
    newPassword: newPw.length > 0,
    otp: otp.length ? { count: otp.length, split: otp.length > 1, label: labelOf(otp[0]), maxLength: otp[0].maxLength > 0 && otp[0].maxLength < 13 ? otp[0].maxLength : null } : null,
    otpHint: otpBox ? ownText(otpBox).slice(0, 260) || null : null,
    submit: submit ? label(submit).slice(0, 40) : null,
    captcha,
    error: errorText || null,
    approve: m ? m[0].trim().slice(0, 240) : null,
    loginLink: !!loginLink,
    loggedInMarkers: logout,
    favicon: iconLink ? new URL(iconLink.getAttribute("href"), location.href).href : null,
  };
};

/** Scans every frame and folds the results into one picture: the frame holding the strongest login signal wins. */
async function scanPage(page) {
  const results = [];
  for (const frame of page.frames()) {
    const r = await frame.evaluate(SCAN).catch(() => null);
    if (r) results.push({ ...r, frame });
  }
  const main = results.find((r) => r.frame === page.mainFrame()) ?? results[0] ?? { url: page.url() };
  const rank = (r) => (r.otp ? 3 : r.password ? 2 : r.user ? 1 : 0);
  const form = [...results].sort((a, b) => rank(b) - rank(a))[0];
  return {
    ...main,
    form: form && rank(form) > 0 ? form : null,
    captcha: results.some((r) => r.captcha),
    error: results.map((r) => r.error).find(Boolean) ?? null,
    approve: results.map((r) => r.approve).find(Boolean) ?? null,
    pageUrl: page.url(),
  };
}

const formSignature = (s) => (s.form ? [new URL(s.form.url).pathname, !!s.form.user, !!s.form.password, s.form.otp?.count ?? 0].join("|") : "none");

/** Is this page a login step (vs. the signed-in app)? */
function onLoginStep(s) {
  const f = s.form;
  if (s.captcha) return true;
  if (f?.password || f?.otp) return true;
  if (f?.user && (looksLikeLoginUrl(s.pageUrl) || /log ?in|sign ?in|continue|next/i.test(f.submit ?? ""))) return true;
  return looksLikeLoginUrl(s.pageUrl) && !s.loggedInMarkers;
}

/* ── typing ──────────────────────────────────────────────────────────────── */

async function typeInto(locator, value) {
  await locator.click({ timeout: 8_000 }).catch(() => {});
  await locator.fill("", { timeout: 8_000 }).catch(() => {});
  // Real key events, at a human pace: some forms ignore programmatic fills.
  await locator.pressSequentially(value, { delay: 28, timeout: 30_000 });
  const got = await locator.inputValue().catch(() => value);
  if (got !== value) await locator.fill(value).catch(() => {});
}

async function submitForm(frame, lastField) {
  const btn = frame.locator("[data-doppel-login=submit]").first();
  if ((await btn.count()) && (await btn.isEnabled().catch(() => false))) {
    await btn.click({ timeout: 8_000 }).catch(() => lastField?.press("Enter"));
  } else {
    await lastField?.press("Enter").catch(() => {});
  }
}

async function settle(page, ms = 1500) {
  await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
  await sleep(ms);
}

/* ── the login ───────────────────────────────────────────────────────────── */

/**
 * Signs in to the site behind `url` and saves the login in Doppel's profile for that site.
 *
 * - interactive (default): a headed window plus the local Doppel prompt page; asks the user what it needs.
 * - interactive=false: silent re-login with the Keychain credentials (and TOTP key); fails if it would need the user.
 *
 * `present(promptUrl)` decides how the prompt page reaches the user; by default it opens as a tab in the Doppel
 * window. `onStatus(message)` gets progress lines.
 */
export async function login({
  url,
  checkUrl,
  successUrl,
  successSelector,
  interactive = true,
  headless,
  timeoutMs = 10 * 60_000,
  present,
  onStatus = () => {},
}) {
  const site = siteKey(url);
  const profile = siteProfileDir(site);
  await mkdir(profile, { recursive: true });
  const saved = await getCredentials(site);
  let creds = saved ? { ...saved } : null;
  let remember = false;
  let usedSaved = !!saved;
  const runHeadless = headless ?? !interactive;
  // A headless browser has no window to show the prompt in: use the user's own browser instead.
  if (interactive && runHeadless && !present) present = openExternally;

  let context;
  try {
    context = await chromium.launchPersistentContext(profile, browserLaunchOptions({ headless: runHeadless, viewport: runHeadless ? { width: 1280, height: 860 } : null }));
  } catch (e) {
    if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(String(e?.message))) throw new Error(`Another Doppel login for ${site} is already running. Finish or close that window first.`);
    throw e;
  }
  await context.addInitScript("globalThis.__name ??= (fn) => fn;");

  const prompt = interactive ? await startPrompt({ site, canRemember: keychainAvailable() }) : null;
  let promptPage = null;
  let sitePage = context.pages()[0] ?? (await context.newPage());
  // Sign-in popups ("Continue with Google" windows) become the page we watch while they're open.
  const popups = [];
  context.on("page", (p) => {
    if (prompt && p.url().startsWith(prompt.url)) return;
    popups.push(p);
    p.on("close", () => popups.splice(popups.indexOf(p), 1));
  });
  const active = () => [...popups].reverse().find((p) => !p.isClosed() && !(prompt && p.url().startsWith(prompt.url))) ?? sitePage;

  const status = (message, phase = "working", extra = {}) => {
    onStatus(message);
    prompt?.show({ phase, message, ...extra });
  };

  const result = { site, url, signedIn: false, steps: [] };
  let clickedLoginLink = false;
  let submittedAny = false;
  let userSaysDone = false;
  const note = (s) => {
    result.steps.push(s);
    onStatus(s);
    prompt?.log(s);
  };

  try {
    await sitePage.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await settle(sitePage, 1200);
    prompt?.log(`Opened ${new URL(sitePage.url()).host}${new URL(sitePage.url()).pathname}`);
    if (saved) prompt?.log("Found a saved login in the Keychain");

    if (prompt) {
      onStatus(`Doppel's sign-in page for ${site} is open (match code ${prompt.code}). The user enters their credentials there.`);
      result.matchCode = prompt.code;
      if (present) await present(prompt.url);
      else {
        promptPage = await context.newPage();
        await promptPage.goto(prompt.url);
        await promptPage.bringToFront();
      }
    }

    const deadline = Date.now() + timeoutMs;
    const attempts = new Map();
    const triedCodes = new Set();
    let successStreak = 0;
    let lastPhase = "";

    const showPrompt = async (phase, extra) => {
      prompt?.show({ phase, ...extra });
      if (promptPage && lastPhase !== phase && ["credentials", "code"].includes(phase)) await promptPage.bringToFront().catch(() => {});
      if (promptPage && ["working"].includes(phase) && lastPhase !== phase) await active().bringToFront().catch(() => {});
      lastPhase = phase;
    };
    const needUser = (why) => {
      if (!interactive) throw new LoginRequiredError(url, `Signing in to ${site} needs you (${why}). Run doppel_login interactively.`);
    };

    while (Date.now() < deadline) {
      const page = active();
      const s = await scanPage(page);
      prompt?.show({ ...(s.favicon ? { favicon: s.favicon } : {}), target: page.url() });

      // Answers from the prompt page.
      const answer = prompt?.take();
      if (answer?.type === "credentials") {
        creds = { username: answer.username, password: answer.password, totp: undefined };
        if (answer.totp) {
          try {
            creds.totp = parseTotp(answer.totp);
          } catch (e) {
            await showPrompt("credentials", { error: e.message, fields: { username: answer.username } });
            continue;
          }
        }
        remember = !!answer.remember;
        usedSaved = false;
        attempts.clear();
        note("Received your username and password");
      } else if (answer?.type === "code") {
        const f = s.form?.otp ? s.form : null;
        if (f) {
          await enterCode(f.frame, f.otp, answer.code);
          triedCodes.add(answer.code);
          submittedAny = true;
          note("Entered your code");
          status("Checking the code…");
          await settle(page);
          continue;
        }
      } else if (answer?.type === "focus") {
        await page.bringToFront().catch(() => {});
      } else if (answer?.type === "done") {
        userSaysDone = true;
      } else if (answer?.type === "cancel") {
        throw new Error("Sign-in cancelled.");
      }

      // Signed in?
      const explicit =
        (successUrl && page.url().includes(successUrl)) || (successSelector && (await page.locator(successSelector).first().isVisible().catch(() => false)));
      const looksDone = explicit || (!onLoginStep(s) && (submittedAny || clickedLoginLink || userSaysDone || s.loggedInMarkers || !looksLikeLoginUrl(url)));
      if (looksDone && !s.newPassword) {
        successStreak += 1;
        if (successStreak >= 2 || explicit || userSaysDone) break;
        await sleep(1200);
        continue;
      }
      successStreak = 0;

      // A landing page with a "Log in" link: follow it once.
      if (!s.form && !s.captcha && s.loginLink && !clickedLoginLink) {
        clickedLoginLink = true;
        note("Opened the sign-in page");
        for (const fr of page.frames()) {
          const link = fr.locator("[data-doppel-login=loginlink]").first();
          if (await link.count().catch(() => 0)) {
            await link.click({ timeout: 8_000 }).catch(() => {});
            break;
          }
        }
        await settle(page);
        continue;
      }

      if (s.captcha) {
        needUser("a security check");
        if (runHeadless) throw new Error("The site shows a security check; run doppel_login with headless=false.");
        await page.bringToFront().catch(() => {});
        await showPrompt("captcha", { message: `${site} is showing a security check. Solve it in the ${site} tab; Doppel continues on its own afterwards.` });
        await prompt?.wait(1500);
        continue;
      }

      const f = s.form;
      if (f?.otp) {
        if (creds?.totp) {
          if (totpSecondsLeft(creds.totp) < 4) await sleep(4500);
          const code = totpCode(creds.totp);
          if (!triedCodes.has(code)) {
            triedCodes.add(code);
            await enterCode(f.frame, f.otp, code);
            submittedAny = true;
            note("Entered a code from your authenticator key");
            status("Checking the code…");
            await settle(page);
            continue;
          }
        }
        needUser("a two-factor code");
        await showPrompt("code", { hint: s.otpHint, error: triedCodes.size ? s.error : null, message: "", fields: { maxLength: f.otp.split ? f.otp.count : f.otp.maxLength } });
        await prompt?.wait(1500);
        continue;
      }

      if (f?.password || f?.user) {
        const sig = formSignature(s);
        const tries = attempts.get(sig) ?? 0;
        // A visible error after our submit means the site refused these credentials: don't send them again.
        const refused = tries > 0 && !!s.error;
        if (refused) attempts.set(sig, 2);
        if (creds && !refused && tries < 2 && !(tries > 0 && Date.now() - (attempts.get(`${sig}@`) ?? 0) < 6000)) {
          attempts.set(sig, tries + 1);
          attempts.set(`${sig}@`, Date.now());
          await showPrompt("working", { message: "Signing in…" });
          const userField = f.frame.locator("[data-doppel-login=user]").first();
          const pwField = f.frame.locator("[data-doppel-login=password]").first();
          let last = null;
          if (f.user && creds.username && f.user.value !== creds.username) {
            await typeInto(userField, creds.username);
            last = userField;
          }
          if (f.password && creds.password) {
            await typeInto(pwField, creds.password);
            last = pwField;
          }
          if (last || f.user?.value) {
            await submitForm(f.frame, last ?? userField);
            submittedAny = true;
            note(f.password ? (f.user ? "Entered your username and password" : "Entered your password") : "Entered your username");
            await settle(page);
          }
          continue;
        }
        // No (working) credentials: ask.
        if (creds && (refused || tries >= 2)) {
          note(usedSaved ? `The saved login was refused${s.error ? `: ${s.error}` : ""}` : `${site} said: ${s.error ?? "the login didn't work"}`);
          creds = null;
        }
        needUser(usedSaved ? "the saved login no longer works" : "a username and password");
        await showPrompt("credentials", {
          error: refused || tries >= 2 || (submittedAny && s.error) ? s.error ?? "The site didn't accept that. Check and try again." : null,
          fields: { usernameLabel: f.user?.label || null, passwordLabel: f.password?.label || null, username: f.user?.value || creds?.username || null },
          message: "",
        });
        await prompt?.wait(1500);
        continue;
      }

      if (s.approve) {
        needUser("approval on another device");
        await showPrompt("approve", { message: s.approve });
        await prompt?.wait(2000);
        continue;
      }

      // Something Doppel can't read (account pickers, passkeys, consent screens, custom widgets): the user finishes.
      needUser("a step Doppel can't fill in");
      await page.bringToFront().catch(() => {});
      await showPrompt("manual", {
        message: `This step needs you: pick your account, use your passkey or accept the prompt in the ${site} tab. Doppel notices when you're signed in.`,
      });
      await prompt?.wait(2000);
    }

    if (Date.now() >= deadline) throw new Error(`Timed out waiting for the sign-in to ${site} to finish.`);

    // Prove it: open the page we're meant to reach and make sure it isn't a login wall.
    status("Checking the login…");
    const verifyUrl = checkUrl ?? url;
    const check = sitePage;
    await check.goto(verifyUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await settle(check, 1500);
    const after = await scanPage(check);
    if (onLoginStep(after) && !(successSelector && (await check.locator(successSelector).first().isVisible().catch(() => false)))) {
      throw new Error(`Still on a sign-in page after logging in (${check.url()}).`);
    }

    if (remember && creds) {
      await saveCredentials(site, { username: creds.username, password: creds.password, totp: creds.totp });
      note("Saved the login to your Keychain");
    }
    const meta = {
      site,
      loginUrl: url,
      checkUrl: verifyUrl,
      landedOn: check.url(),
      title: await check.title().catch(() => ""),
      signedInAt: new Date().toISOString(),
    };
    await writeFile(path.join(profile, "doppel-site.json"), JSON.stringify(meta, null, 2));
    const stored = remember ? true : !!saved && usedSaved;
    const reg = await updateRegistry(site, {
      ...meta,
      account: maskAccount(creds?.username ?? saved?.username),
      remembered: stored,
      autoTwoFactor: !!(creds?.totp ?? saved?.totp),
    });
    prompt?.show({ phase: "done", account: maskAccount(creds?.username ?? saved?.username), message: `Doppel can now capture pages on ${site} behind the login.` });
    await sleep(prompt ? 1500 : 0);
    return { ...result, signedIn: true, alreadySignedIn: !submittedAny && !userSaysDone && !clickedLoginLink, ...reg };
  } catch (e) {
    prompt?.show({ phase: "failed", message: e?.message ?? String(e) });
    await sleep(prompt ? 1200 : 0);
    throw e;
  } finally {
    prompt?.close();
    await context.close().catch(() => {});
  }
}

/** Types a code into a single field or into one-character boxes. */
async function enterCode(frame, otp, code) {
  if (otp.split) {
    const first = frame.locator("[data-doppel-login=otp0]").first();
    await first.click({ timeout: 8_000 }).catch(() => {});
    await frame.page().keyboard.type(code, { delay: 60 });
  } else {
    await typeInto(frame.locator("[data-doppel-login=otp0]").first(), code);
  }
  const btn = frame.locator("[data-doppel-login=submit]").first();
  await sleep(300);
  // Many code forms submit on the last digit; only click if the form is still there.
  if ((await btn.count().catch(() => 0)) && (await btn.isVisible().catch(() => false)) && (await btn.isEnabled().catch(() => false))) {
    await btn.click({ timeout: 5_000 }).catch(() => {});
  } else if (!otp.split) {
    await frame.locator("[data-doppel-login=otp0]").first().press("Enter").catch(() => {});
  }
}

/** Forget a site: drops Doppel's profile, the Keychain entry and the registry row. */
export async function forgetSite(site) {
  const { rm } = await import("node:fs/promises");
  const { deleteCredentials } = await import("./vault.mjs");
  const key = siteKey(site);
  await rm(siteProfileDir(key), { recursive: true, force: true });
  const keychain = await deleteCredentials(key);
  await updateRegistry(key, null);
  return { site: key, forgot: true, keychainEntryRemoved: keychain };
}
