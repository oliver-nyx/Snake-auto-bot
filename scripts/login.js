// Logs in to the 1win account and keeps the session for the live harness
// (LOGIN=1 node scripts/live-demo.js). The site shows a slider puzzle on login; a
// person solves it, nothing here tries to.
//
// Default: an ordinary Chrome window opens with its own profile folder and no
// Playwright control. Type the email and password, press Log in, solve the puzzle,
// then close the window. The session is read from that profile and checked the way
// live-demo.js uses it (headless Chrome, fresh context with the saved state).
// Two slides in the Playwright-controlled window (2026-12-18) both ended with the
// form back and no login.
//
// LOGIN_BROWSER=playwright: the Playwright-controlled window instead; with
// VR_LOGIN_EMAIL and VR_LOGIN_PASSWORD set it fills in and sends the form once.
//
//   npm run login                 HOST_RULES as for live-demo.js
//   LOGIN_WAIT_S                  how long to wait for the login (default 1800; 600 with playwright)
//   CHROME_PATH                   chrome.exe when it is not in a standard place
//
// The session goes to live-out/auth-state.json and the profile to
// live-out/chrome-profile: local and git-ignored, but both give access to the
// account while the session lasts. Delete them to log out the harness.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');
const account = require('./lib/account');

const OUT = path.join(__dirname, '..', 'live-out');
const AUTH_STATE = path.join(OUT, 'auth-state.json');
const PROFILE = path.join(OUT, 'chrome-profile');
const TARGET_URL = 'https://1win.com/casino/play/v_viperroyale:viperroyale';
const AUTOMATED = process.env.LOGIN_BROWSER === 'playwright';
const WAIT_MS = 1000 * +(process.env.LOGIN_WAIT_S || (AUTOMATED ? 600 : 1800));
const HOST_RULES = process.env.HOST_RULES ? [`--host-resolver-rules=${process.env.HOST_RULES}`] : [];
const creds = { email: process.env.VR_LOGIN_EMAIL || '', password: process.env.VR_LOGIN_PASSWORD || '' };
delete process.env.VR_LOGIN_EMAIL;
delete process.env.VR_LOGIN_PASSWORD; // not inherited by the browser process

function chromePath() {
  const tail = path.join('Google', 'Chrome', 'Application', 'chrome.exe');
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA];
  const candidates = [process.env.CHROME_PATH, ...roots.filter(Boolean).map((r) => path.join(r, tail))];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function openPage(ctx) {
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  return page;
}

// The session in the profile, saved to AUTH_STATE when it is logged in.
async function exportProfileSession() {
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chrome', headless: true, args: HOST_RULES, locale: 'en-US' });
  try {
    if (!(await account.isLoggedIn(await openPage(ctx)))) return false;
    await ctx.storageState({ path: AUTH_STATE });
    return true;
  } finally {
    await ctx.close();
  }
}

// AUTH_STATE as live-demo.js loads it; the page it saw goes to live-out/login-check.png.
async function savedSessionWorks() {
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: HOST_RULES });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, locale: 'en-US', storageState: AUTH_STATE });
    const page = await openPage(ctx);
    const ok = await account.isLoggedIn(page);
    await page.screenshot({ path: path.join(OUT, 'login-check.png') }).catch(() => {});
    return ok;
  } finally {
    await browser.close();
  }
}

// Resolves when the window's browser process exits; false on timeout (then closed).
function waitWindowClosed(chrome) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { chrome.kill(); resolve(false); }, WAIT_MS);
    chrome.on('error', (e) => { clearTimeout(timer); reject(e); });
    chrome.on('exit', () => {
      clearTimeout(timer);
      // An instance already running on this profile takes the URL and the new process exits.
      if (Date.now() - t0 < 5000) reject(new Error(`Chrome exited at once: close any other window using ${PROFILE} and retry`));
      else resolve(true);
    });
  });
}

async function plainWindowLogin() {
  fs.mkdirSync(PROFILE, { recursive: true });
  if (fs.readdirSync(PROFILE).length && (await exportProfileSession())) {
    console.log('[login] the profile is already logged in');
    return;
  }
  const exe = chromePath();
  if (!exe) throw new Error('Chrome not found: set CHROME_PATH');
  const chrome = spawn(exe, [`--user-data-dir=${PROFILE}`, '--lang=en-US', '--no-first-run', '--no-default-browser-check', ...HOST_RULES, TARGET_URL],
    { stdio: 'ignore' });
  console.log('[login] in the Chrome window that opened: Login, Email tab, type email and password, Log in, solve the puzzle;');
  console.log('[login] when the page shows you logged in, close that window');
  if (!(await waitWindowClosed(chrome))) throw new Error(`window still open after ${WAIT_MS / 1000} s; closed it`);
  if (!(await exportProfileSession())) throw new Error('the profile is not logged in (window closed before the login finished?)');
}

async function automatedWindowLogin() {
  const browser = await chromium.launch({ channel: 'chrome', headless: false, args: HOST_RULES });
  try {
    const ctx = await browser.newContext({ viewport: null, locale: 'en-US', ...(fs.existsSync(AUTH_STATE) ? { storageState: AUTH_STATE } : {}) });
    const page = await openPage(ctx);
    if (await account.isLoggedIn(page)) {
      await ctx.storageState({ path: AUTH_STATE });
      console.log('[login] already logged in');
      return;
    }
    if (!(await account.openLoginForm(page))) throw new Error('no Login button on the page');
    if (creds.email && creds.password) {
      await account.submitLogin(page, creds);
      console.log('[login] form sent; if a puzzle shows, solve it in the browser window');
    } else {
      console.log('[login] enter your email and password in the browser window, press Log in, and solve the puzzle if one shows');
    }
    const r = await account.waitLoggedIn(page, WAIT_MS, () => { console.log('[login] puzzle shown: slide the piece into place in the window'); });
    if (!r.ok) throw new Error(`not logged in: ${r.reason}`);
    await page.waitForTimeout(2000);
    await ctx.storageState({ path: AUTH_STATE });
  } finally {
    await browser.close();
  }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (AUTOMATED) await automatedWindowLogin();
  else await plainWindowLogin();
  if (!(await savedSessionWorks())) throw new Error(`session saved to ${AUTH_STATE}, but a fresh headless context loading it is logged out`);
  console.log(`[login] logged in; session saved to ${AUTH_STATE} and checked as live-demo.js loads it`);
})().catch((e) => { console.error('[login] ' + String(e.message || e).split('\n')[0]); process.exit(1); });
