// Extract GeeTest parameters from the page, solve via captcha providers, apply tokens / drag slider.
'use strict';

const captchaSolvers = require('./captcha-solvers');

function parseQuery(url) {
  try {
    const u = new URL(url);
    return {
      gt: u.searchParams.get('gt') || null,
      challenge: u.searchParams.get('challenge') || null,
      captchaId: u.searchParams.get('captcha_id') || null,
    };
  } catch {
    return { gt: null, challenge: null, captchaId: null };
  }
}

// Must run on BrowserContext before navigation so initGeetest4 is hooked.
function primeGeeTestHooks(context) {
  return context.addInitScript(() => {
    const wrapInit = (name) => {
      let cur = window[name];
      const set = (fn) => {
        if (typeof fn !== 'function') {
          cur = fn;
          return;
        }
        cur = function (...args) {
          const last = args[args.length - 1];
          if (typeof last === 'function') {
            const userCb = last;
            args[args.length - 1] = (captchaObj) => {
              window.__geetestCaptcha = captchaObj;
              window.__geetest4Captcha = captchaObj;
              window.__geetestSuccessFns = window.__geetestSuccessFns || [];
              if (captchaObj && typeof captchaObj.onSuccess === 'function') {
                const orig = captchaObj.onSuccess.bind(captchaObj);
                captchaObj.onSuccess = (fn) => {
                  if (typeof fn === 'function') window.__geetestSuccessFns.push(fn);
                  return orig(fn);
                };
              }
              return userCb(captchaObj);
            };
          }
          return fn.apply(this, args);
        };
      };
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: () => cur,
        set,
      });
      if (typeof cur === 'function') set(cur);
    };
    wrapInit('initGeetest4');
    wrapInit('initGeetest');
  });
}

/** @returns {{ gt, challenge, captchaId, version, apiServer, detach }} */
function installGeeTestSniffer(page) {
  const bag = {
    gt: null, challenge: null, captchaId: null, version: null, apiServer: null, initParameters: null,
  };

  const onRequest = (req) => {
    const u = req.url();
    if (!/geetest|gcaptcha4|captcha_id/i.test(u)) return;
    const q = parseQuery(u);
    if (q.gt) bag.gt = q.gt;
    if (q.challenge) bag.challenge = q.challenge;
    if (q.captchaId) {
      bag.captchaId = q.captchaId;
      bag.gt = bag.gt || q.captchaId;
      bag.version = 4;
    }
    if (/gcaptcha4/i.test(u)) bag.version = 4;
    const m = u.match(/https?:\/\/([a-z0-9-]+\.geetest\.com)/i);
    if (m && m[1] !== 'api.geetest.com') bag.apiServer = m[1].replace(/\.geetest\.com$/i, '');
  };

  const onResponse = async (res) => {
    const u = res.url();
    if (!/geetest|gcaptcha4|captcha_id/i.test(u)) return;
    const q = parseQuery(u);
    if (q.gt) bag.gt = q.gt;
    if (q.challenge) bag.challenge = q.challenge;
    if (q.captchaId) {
      bag.captchaId = q.captchaId;
      bag.gt = bag.gt || q.captchaId;
      bag.version = 4;
    }
    try {
      const text = await res.text();
      let j;
      try { j = JSON.parse(text); } catch {
        const m = text.match(/\((\{[\s\S]*\})\)\s*;?\s*$/);
        j = m ? JSON.parse(m[1]) : null;
      }
      if (!j) return;
      if (j.challenge) bag.challenge = j.challenge;
      if (j.gt) bag.gt = j.gt;
      if (j.data?.challenge) bag.challenge = j.data.challenge;
      if (j.data?.gt) bag.gt = j.data.gt;
      const data = j.data || j;
      if (data && (data.lot_number || data.captcha_id || data.process_token)) {
        const init = { riskType: 'slide' };
        for (const k of ['lot_number', 'process_token', 'payload', 'pt', 'captcha_type']) {
          if (data[k] != null) init[k] = data[k];
        }
        if (data.captcha_id) bag.gt = bag.gt || data.captcha_id;
        bag.initParameters = init;
        bag.version = 4;
      }
    } catch {
      /* not JSON */
    }
  };

  page.on('request', onRequest);
  page.on('response', onResponse);
  return {
    bag,
    detach() {
      page.off('request', onRequest);
      page.off('response', onResponse);
    },
  };
}

async function readGeeTestFromFrame(frame) {
  return frame.evaluate(() => {
    const out = { gt: null, challenge: null, captchaId: null, version: null };
    for (const s of document.querySelectorAll('script[src]')) {
      const src = s.getAttribute('src') || '';
      if (!/geetest|gcaptcha4/i.test(src)) continue;
      try {
        const u = new URL(src, location.href);
        const cid = u.searchParams.get('captcha_id');
        const gt = u.searchParams.get('gt');
        if (cid) {
          out.captchaId = cid;
          out.gt = cid;
          out.version = 4;
        }
        if (gt) out.gt = gt;
      } catch {
        /* ignore */
      }
    }
    const root = document.querySelector('.geetest_holder,.geetest_box,[class*="geetest"]');
    if (root) {
      out.gt = out.gt || root.getAttribute('data-gt');
      out.challenge = out.challenge || root.getAttribute('data-challenge');
    }
    if (window.initGeetest4 || document.querySelector('script[src*="gcaptcha4"]')) out.version = out.version || 4;
    const html = document.documentElement?.innerHTML || '';
    const cid = html.match(/captcha_id["'\s:=]+([a-f0-9-]{32,36})/i)?.[1];
    if (cid) {
      out.captchaId = cid;
      out.gt = out.gt || cid;
      out.version = 4;
    }
    return out;
  }).catch(() => null);
}

async function collectGeeTestParams(page, sniffer) {
  const merged = { ...sniffer.bag };
  for (const frame of page.frames()) {
    const p = await readGeeTestFromFrame(frame);
    if (!p) continue;
    if (p.gt) merged.gt = p.gt;
    if (p.challenge) merged.challenge = p.challenge;
    if (p.captchaId) {
      merged.captchaId = p.captchaId;
      merged.gt = merged.gt || p.captchaId;
      merged.version = 4;
    }
    if (p.version) merged.version = p.version;
  }
  if (merged.captchaId && !merged.gt) merged.gt = merged.captchaId;
  if (!merged.version && merged.challenge) merged.version = 3;
  if (!merged.version && merged.gt) merged.version = 4;
  return merged;
}

function sliderDistance(solution) {
  if (!solution?.captcha_output) return null;
  try {
    const j = JSON.parse(solution.captcha_output);
    if (typeof j.distance === 'number') return j.distance;
  } catch {
    /* plain token */
  }
  const m = String(solution.captcha_output).match(/"distance"\s*:\s*(\d+)/);
  return m ? +m[1] : null;
}

async function dragSliderOnPage(page, distancePx) {
  const selectors = [
    '.geetest_slider_button',
    '.geetest_btn',
    '[class*="geetest_slider"] button',
    '[class*="slider"][class*="button"]',
    '[class*="Slider"] [role="slider"]',
  ];
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    if (!(await loc.count()) || !(await loc.isVisible().catch(() => false))) continue;
    const box = await loc.boundingBox();
    if (!box) continue;
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    const endX = startX + distancePx;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    const steps = 28 + Math.floor(Math.random() * 8);
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const ease = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      const x = startX + (endX - startX) * ease + (Math.random() - 0.5) * 1.5;
      const y = startY + (Math.random() - 0.5) * 2;
      await page.mouse.move(x, y, { steps: 1 });
      await page.waitForTimeout(12 + Math.floor(Math.random() * 18));
    }
    await page.mouse.up();
    return sel;
  }
  return null;
}

async function applySolutionOnFrame(frame, solution) {
  return frame.evaluate((sol) => {
    const isV3 = sol.validate != null;
    const v4 = {
      captcha_id: sol.captcha_id,
      lot_number: sol.lot_number,
      pass_token: sol.pass_token,
      gen_time: sol.gen_time,
      captcha_output: sol.captcha_output,
    };
    const v3 = {
      geetest_challenge: sol.challenge,
      geetest_validate: sol.validate,
      geetest_seccode: sol.seccode,
    };
    const validate = isV3 ? v3 : v4;
    const pairs = Object.entries(isV3 ? v3 : v4);

    const fire = (captcha) => {
      if (!captcha || typeof captcha !== 'object') return 0;
      const cbs = [
        captcha._successCallback,
        captcha.successCallback,
        captcha.onSuccessCallback,
        captcha._config?.onSuccess,
        captcha.config?.onSuccess,
      ].filter((f) => typeof f === 'function');
      if (Array.isArray(captcha._successCallbacks)) {
        for (const f of captcha._successCallbacks) if (typeof f === 'function') cbs.push(f);
      }
      let n = 0;
      for (const f of cbs) {
        try { f(validate); n += 1; } catch { /* next */ }
      }
      return n;
    };

    for (const cap of [window.__geetest4Captcha, window.__geetestCaptcha]) {
      if (cap && typeof cap === 'object') {
        cap.getValidate = () => validate;
      }
    }
    let n = fire(window.__geetest4Captcha) + fire(window.__geetestCaptcha);
    if (Array.isArray(window.__geetestSuccessFns)) {
      for (const f of window.__geetestSuccessFns) {
        if (typeof f !== 'function') continue;
        try { f(); n += 1; } catch { try { f(validate); n += 1; } catch { /* next */ } }
      }
    }
    if (n > 0) return `captcha.onSuccess x${n}`;

    const cbNames = ['geetestCallback', 'captchaCallback', 'onCaptchaSuccess', 'captchaSuccessCallback'];
    for (const name of cbNames) {
      const fn = window[name];
      if (typeof fn === 'function') {
        try { fn(validate); return `window.${name}`; } catch { /* next */ }
      }
    }
    for (const k of Object.keys(window)) {
      if (typeof window[k] !== 'function') continue;
      if (!/^(geetest|captcha)/i.test(k)) continue;
      if (!/(callback|success|verify)$/i.test(k) || /^init/i.test(k)) continue;
      try { window[k](validate); return `window.${k}`; } catch { /* next */ }
    }

    let wrote = false;
    for (const form of document.querySelectorAll('form')) {
      for (const [name, val] of pairs) {
        if (val == null) continue;
        let input = form.querySelector(`input[name="${name}"]`);
        if (!input) {
          input = document.createElement('input');
          input.type = 'hidden';
          input.name = name;
          form.appendChild(input);
        }
        input.value = val;
        wrote = true;
      }
    }
    if (wrote) return 'hidden-inputs';

    window.postMessage({ type: 'geetest', geetest: validate, ...validate }, '*');
    return null;
  }, solution).catch(() => null);
}

async function applyGeeTestSolution(page, solution) {
  let how = null;
  for (const frame of page.frames()) {
    const r = await applySolutionOnFrame(frame, solution);
    if (r) how = r;
  }
  return how;
}

async function solveAndApply(page, websiteURL, sniffer) {
  let params = null;
  for (let i = 0; i < 12; i++) {
    params = await collectGeeTestParams(page, sniffer);
    if (params.gt && (params.version === 4 || params.challenge)) break;
    await page.waitForTimeout(1000);
  }
  if (!params?.gt) throw new Error('GeeTest gt/captcha_id not found on the page (not a GeeTest puzzle?)');
  if (params.version === 3 && !params.challenge) throw new Error('GeeTest v3 challenge not captured from the page');

  const version = params.version === 3 ? 3 : 4;
  const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => null);
  const initParameters = params.initParameters || { riskType: 'slide', captcha_id: params.gt };
  if (initParameters.captcha_id == null) initParameters.captcha_id = params.gt;

  const { provider, solution } = await captchaSolvers.solveGeeTest({
    websiteURL: websiteURL.split('#')[0],
    gt: params.gt,
    challenge: params.challenge,
    version,
    geetestApiServerSubdomain: params.apiServer,
    initParameters,
    userAgent,
  });
  console.log(`[captcha] GeeTest v${version} solved by ${provider}`);

  const merged = { ...solution };
  if (version === 3 && params.challenge && !merged.challenge) merged.challenge = params.challenge;
  if (merged.captcha_id && !merged.lot_number && params.initParameters?.lot_number) {
    merged.lot_number = params.initParameters.lot_number;
  }

  const how = await applyGeeTestSolution(page, merged);
  await page.waitForTimeout(1500);
  const still = await page.evaluate(() => /slide to complete the puzzle/i.test(document.body?.innerText || '')).catch(() => true);
  if (still) {
    await applyGeeTestSolution(page, merged);
    await page.waitForTimeout(1500);
  }
  await page.waitForTimeout(1000);
  const dist = sliderDistance(merged);
  let dragged = null;
  if (dist != null) dragged = await dragSliderOnPage(page, dist);
  return { version, how, dragged, params, provider };
}

module.exports = {
  primeGeeTestHooks,
  installGeeTestSniffer,
  collectGeeTestParams,
  solveAndApply,
  applyGeeTestSolution,
  dragSliderOnPage,
};