// 1win account login (Playwright page). The email form of the site's Login dialog,
// observed 2026-12-18: header button "Login", tabs "Phone" | "Email",
// input[type=email], input[type=password], submit "Log in". Logged out, the header
// shows a "Registration" button. Sending the form brought up a slider puzzle
// ("Slide to complete the puzzle") in headless Chrome: a person solves it
// (scripts/login.js opens a visible window for that); nothing here tries to.
// Credentials are passed in and never logged. One submit per call, no retries:
// repeated failed logins can lock an account.
'use strict';

const REGISTRATION = /^\s*Registration\s*$/;
const PUZZLE = /Slide to complete the puzzle/i;

async function visibleButton(page, name) {
  const loc = page.getByRole('button', { name });
  const n = await loc.count();
  for (let i = 0; i < n; i++) if (await loc.nth(i).isVisible().catch(() => false)) return loc.nth(i);
  return null;
}

// Logged out while the header offers Registration. The header renders a few
// seconds after the page: until either it or the login form shows, wait.
async function isLoggedIn(page, settleMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < settleMs) {
    if (await visibleButton(page, REGISTRATION)) return false;
    if (await visibleButton(page, /^\s*(Login|Log in)\s*$/) === null && Date.now() - t0 > 4000) return true;
    await page.waitForTimeout(500);
  }
  return !(await visibleButton(page, REGISTRATION));
}

async function hasPuzzle(page) {
  return page.evaluate((re) => new RegExp(re, 'i').test(document.body.innerText || '')
    || !!document.querySelector('iframe[src*="captcha"],iframe[src*="turnstile"],iframe[src*="challenges"],.g-recaptcha,.h-captcha,[data-sitekey]'),
  PUZZLE.source).catch(() => false);
}

// Opens the Login dialog on its Email tab. false when there is no Login button.
async function openLoginForm(page) {
  const open = await visibleButton(page, /^\s*Login\s*$/) || await visibleButton(page, /^\s*Log in\s*$/);
  if (!open) return false;
  await open.click();
  const tab = page.getByRole('button', { name: /^\s*Email\s*$/ }).first();
  await tab.waitFor({ state: 'visible', timeout: 15000 });
  await tab.click();
  await page.locator('input[type=email]:visible').first().waitFor({ state: 'visible', timeout: 15000 });
  return true;
}

// Fills the open form and sends it once.
async function submitLogin(page, { email, password }) {
  await page.locator('input[type=email]:visible').first().fill(email);
  await page.locator('input[type=password]:visible').first().fill(password);
  await page.locator('xpath=//input[@type="password"]/ancestor::*[.//button[normalize-space()="Log in"]][1]//button[normalize-space()="Log in"]')
    .first().click({ timeout: 10000 });
}

// Waits for the header to lose Registration. onPuzzle(): called once when a
// puzzle shows; return false to stop waiting (headless: nobody can solve it).
async function waitLoggedIn(page, timeoutMs, onPuzzle) {
  const t0 = Date.now();
  let told = false;
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(1000);
    if (!(await visibleButton(page, REGISTRATION)) && !(await hasPuzzle(page))) return { ok: true };
    if (!told && await hasPuzzle(page)) {
      told = true;
      if (onPuzzle && onPuzzle() === false) return { ok: false, reason: 'puzzle' };
    }
  }
  return { ok: false, reason: told ? 'puzzle not solved in time' : 'still logged out' };
}

// Headless: log in unless already logged in. {ok, reused, reason}.
async function logIn(page, creds, timeoutMs = 25000) {
  if (await isLoggedIn(page)) return { ok: true, reused: true, reason: 'already logged in' };
  if (!(await openLoginForm(page))) return { ok: false, reason: 'no login button' };
  await submitLogin(page, creds);
  const r = await waitLoggedIn(page, timeoutMs, () => false);
  return { ...r, reused: false, reason: r.ok ? 'logged in' : r.reason };
}

module.exports = { isLoggedIn, hasPuzzle, openLoginForm, submitLogin, waitLoggedIn, logIn };
