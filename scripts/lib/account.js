// 1win account login (Playwright page). The email form of the site's Login dialog,
// observed 2026-12-18: header button "Login", tabs "Phone" | "Email",
// input[type=email], input[type=password], submit "Log in". Logged out, the header
// shows a "Registration" button. Sending the form brings up a GeeTest slider puzzle
// ("Slide to complete the puzzle"). With a solver API key (CapSolver, 2Captcha, etc.),
// scripts/login.js solves it automatically; otherwise a person solves it in the window.
// Credentials are passed in and never logged. One submit per call, no retries:
// repeated failed logins can lock an account.
'use strict';

const geetest = require('./geetest');
const { hasAnySolverKey, solveRecaptchaV2 } = require('./captcha-solvers');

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
  const emailLoc = page.locator('input[type=email]:visible').first();
  await emailLoc.waitFor({ state: 'visible', timeout: 30000 });
  await emailLoc.fill(email);
  await page.locator('input[type=password]:visible').first().fill(password);
  await page.locator('xpath=//input[@type="password"]/ancestor::*[.//button[normalize-space()="Log in"]][1]//button[normalize-space()="Log in"]')
    .first().click({ timeout: 10000 });
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForTimeout(2000);
}

// Waits for the header to lose Registration. onPuzzle(page): async, called once when a
// puzzle shows; return false to stop waiting.
async function waitLoggedIn(page, timeoutMs, onPuzzle) {
  const t0 = Date.now();
  let told = false;
  while (Date.now() - t0 < timeoutMs) {
    try {
      await page.waitForTimeout(1000);
    } catch (e) {
      if (/closed|detached/i.test(String(e.message || e))) return { ok: false, reason: 'browser window closed' };
      throw e;
    }
    if (page.isClosed()) return { ok: false, reason: 'browser window closed' };
    if (!(await visibleButton(page, REGISTRATION)) && !(await hasPuzzle(page))) return { ok: true };
    if (!told && await hasPuzzle(page)) {
      told = true;
      if (onPuzzle) {
        const cont = await onPuzzle(page);
        if (cont === false) return { ok: false, reason: 'puzzle' };
      }
    }
  }
  return { ok: false, reason: told ? 'puzzle not solved in time' : 'still logged out' };
}

// GeeTest slider solve (installGeeTestSniffer + primeGeeTestHooks on the context earlier).
async function solveLoginPuzzle(page, sniffer) {
  const retry = page.getByRole('button', { name: /^\s*Retry\s*$/i }).first();
  if (await retry.isVisible().catch(() => false)) await retry.click({ timeout: 5000 }).catch(() => {});
  const sniff = sniffer || geetest.installGeeTestSniffer(page);
  try {
    const out = await geetest.solveAndApply(page, page.url(), sniff);
    const hooked = await page.evaluate(() => !!window.__geetest4Captcha).catch(() => false);
    console.log(`[login] geetest hook=${hooked} load=${JSON.stringify(out.params?.initParameters || null)}`);
    return out;
  } catch (e) {
    const geetestUi = await page.evaluate(() => /slide to complete the puzzle/i.test(document.body?.innerText || '')).catch(() => false);
    if (geetestUi) throw e;
    const siteKey = await page.evaluate(() => {
      const el = document.querySelector('[data-sitekey], .g-recaptcha[data-sitekey]');
      return el?.getAttribute('data-sitekey') || null;
    }).catch(() => null);
    if (siteKey || process.env.RECAPTCHA_SITE_KEY) {
      const ua = await page.evaluate(() => navigator.userAgent).catch(() => null);
      const { provider, solution } = await solveRecaptchaV2({
        websiteURL: page.url().split('#')[0], siteKey: siteKey || process.env.RECAPTCHA_SITE_KEY, userAgent: ua,
      });
      await page.evaluate((token) => {
        const ta = document.querySelector('#g-recaptcha-response, textarea[name="g-recaptcha-response"]');
        if (ta) ta.value = token;
        window.___grecaptcha_cfg = window.___grecaptcha_cfg || {};
      }, solution.gRecaptchaResponse);
      console.log(`[captcha] reCAPTCHA solved by ${provider}`);
      return { provider, recaptcha: true };
    }
    throw e;
  }
}

// Headless: log in unless already logged in. {ok, reused, reason}. Optional useSolver
// enables CapMonster (installGeeTestSniffer on page before calling).
async function logIn(page, creds, timeoutMs = 25000, useSolver = null) {
  const solver = useSolver == null ? hasAnySolverKey() : useSolver;
  const sniffer = solver ? geetest.installGeeTestSniffer(page) : null;
  if (await isLoggedIn(page)) return { ok: true, reused: true, reason: 'already logged in' };
  if (!(await openLoginForm(page))) return { ok: false, reason: 'no login button' };
  await submitLogin(page, creds);
  const r = await waitLoggedIn(page, timeoutMs, solver
    ? async (pg) => { await solveLoginPuzzle(pg, sniffer); return true; }
    : () => false);
  if (sniffer) sniffer.detach();
  return { ...r, reused: false, reason: r.ok ? 'logged in' : r.reason };
}

module.exports = {
  isLoggedIn, hasPuzzle, openLoginForm, submitLogin, waitLoggedIn, logIn,
  solveLoginPuzzle, installGeeTestSniffer: geetest.installGeeTestSniffer, hasAnySolverKey,
};
