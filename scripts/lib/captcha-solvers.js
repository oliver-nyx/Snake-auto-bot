// Multi-provider GeeTest / reCAPTCHA solving (CapSolver, 2Captcha, CapMonster, NextCaptcha).
'use strict';

const capmonster = require('./capmonster');

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function collectKeys() {
  return {
    capsolver: process.env.CAPSOLVER_API_KEY || '',
    twocaptcha: process.env.TWOCAPTCHA_API_KEY || process.env['2CAPTCHA_KEY'] || '',
    capmonster: process.env.CAPMONSTER_API_KEY || '',
    nextcaptcha: process.env.NEXTCAPTCHA_API_KEY || '',
  };
}

function hasAnySolverKey(keys = collectKeys()) {
  return Object.values(keys).some(Boolean);
}

function providerOrder() {
  return (process.env.CAPTCHA_PROVIDER_ORDER || '2captcha,capsolver,capmonster,nextcaptcha')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .map((s) => (s === '2captcha' ? 'twocaptcha' : s));
}

async function capsolverCreate(key, task) {
  const d = await fetch('https://api.capsolver.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientKey: key, task }),
  }).then((r) => r.json());
  if (d.errorId) throw new Error(d.errorDescription || d.errorCode || 'CapSolver createTask');
  return d.taskId;
}

async function capsolverPoll(key, taskId, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(3000);
    const d = await fetch('https://api.capsolver.com/getTaskResult', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientKey: key, taskId }),
    }).then((r) => r.json());
    if (d.errorId) throw new Error(d.errorDescription || d.errorCode || 'CapSolver error');
    if (d.status === 'ready') return d.solution;
  }
  throw new Error('CapSolver timeout');
}

async function solveGeeTestCapsolver(key, p) {
  const task = { type: 'GeeTestTaskProxyless', websiteURL: p.websiteURL };
  if (p.userAgent) task.userAgent = p.userAgent;
  if (p.version === 4) {
    task.captchaId = p.gt;
    task.riskType = p.initParameters?.riskType || 'slide';
    if (p.initParameters) task.initParameters = p.initParameters;
    if (p.geetestApiServerSubdomain) task.geetestApiServerSubdomain = `${p.geetestApiServerSubdomain}.geetest.com`;
  } else {
    task.gt = p.gt;
    task.challenge = p.challenge;
    if (p.geetestApiServerSubdomain) task.geetestApiServerSubdomain = `${p.geetestApiServerSubdomain}.geetest.com`;
  }
  const taskId = await capsolverCreate(key, task);
  return capsolverPoll(key, taskId);
}

async function solveGeeTest2Captcha(key, p) {
  if (p.version === 4 && p.initParameters?.lot_number) {
    const task = {
      type: 'GeeTestTaskProxyless',
      websiteURL: p.websiteURL,
      version: 4,
      initParameters: { ...p.initParameters, captcha_id: p.initParameters.captcha_id || p.gt },
    };
    const d = await fetch('https://api.2captcha.com/createTask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientKey: key, task }),
    }).then((r) => r.json());
    if (d.errorId) throw new Error(d.errorCode || '2Captcha createTask');
    return pollJsonTask('https://api.2captcha.com/getTaskResult', key, d.taskId);
  }
  if (p.version === 4) {
    const q = new URLSearchParams({
      key, method: 'geetest_v4', json: '1', captcha_id: p.gt, pageurl: p.websiteURL,
    });
    if (p.initParameters?.riskType) q.set('risk_type', p.initParameters.riskType);
    const created = await fetch(`https://2captcha.com/in.php?${q}`).then((r) => r.json());
    if (+created.status !== 1) throw new Error(created.request || '2Captcha in.php');
    const id = created.request;
    const t0 = Date.now();
    while (Date.now() - t0 < 120000) {
      await sleep(5000);
      const res = await fetch(`https://2captcha.com/res.php?key=${encodeURIComponent(key)}&action=get&id=${id}&json=1`).then((r) => r.json());
      if (+res.status === 1) return res;
      if (res.request !== 'CAPCHA_NOT_READY') throw new Error(res.request || '2Captcha res.php');
    }
    throw new Error('2Captcha timeout');
  }
  const task = {
    type: 'GeeTestTaskProxyless',
    websiteURL: p.websiteURL,
    version: 3,
    gt: p.gt,
    challenge: p.challenge,
  };
  const d = await fetch('https://api.2captcha.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientKey: key, task }),
  }).then((r) => r.json());
  if (d.errorId) throw new Error(d.errorCode || '2Captcha createTask');
  return pollJsonTask('https://api.2captcha.com/getTaskResult', key, d.taskId);
}

async function pollJsonTask(url, clientKey, taskId, timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await sleep(3000);
    const d = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientKey, taskId }),
    }).then((r) => r.json());
    if (d.errorId) throw new Error(d.errorCode || d.errorDescription || 'solver error');
    if (d.status === 'ready') return d.solution;
  }
  throw new Error('solver timeout');
}

async function solveGeeTestNextCaptcha(key, p) {
  const task = { type: 'GeeTestTaskProxyless', websiteURL: p.websiteURL, version: p.version === 3 ? 3 : 4 };
  if (p.version === 4) {
    task.captchaId = p.gt;
    if (p.initParameters) task.initParameters = p.initParameters;
    else task.initParameters = { riskType: 'slide', captcha_id: p.gt };
  } else {
    task.gt = p.gt;
    task.challenge = p.challenge;
  }
  const d = await fetch('https://api.nextcaptcha.com/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientKey: key, task }),
  }).then((r) => r.json());
  if (d.errorId) throw new Error(d.errorDescription || d.errorCode || 'NextCaptcha createTask');
  return pollJsonTask('https://api.nextcaptcha.com/getTaskResult', key, d.taskId);
}

async function solveGeeTestCapmonster(key, p) {
  return capmonster.solveGeeTest(key, p);
}

const GEE_SOLVERS = {
  capsolver: solveGeeTestCapsolver,
  twocaptcha: solveGeeTest2Captcha,
  capmonster: solveGeeTestCapmonster,
  nextcaptcha: solveGeeTestNextCaptcha,
};

async function solveGeeTest(params, opts = {}) {
  const keys = opts.keys || collectKeys();
  let last;
  for (const name of providerOrder()) {
    const apiKey = keys[name];
    const fn = GEE_SOLVERS[name];
    if (!apiKey || !fn) continue;
    try {
      const solution = await fn(apiKey, params);
      return { provider: name, solution };
    } catch (e) {
      last = e;
      console.log(`[captcha] ${name}: ${String(e.message || e).split('\n')[0]}`);
    }
  }
  throw last || new Error('no captcha solver API key configured');
}

async function solveRecaptchaV2(params, opts = {}) {
  const keys = opts.keys || collectKeys();
  const siteKey = params.siteKey || process.env.RECAPTCHA_SITE_KEY || '';
  if (!siteKey) throw new Error('reCAPTCHA site key missing');
  const payload = {
    websiteURL: params.websiteURL,
    siteKey,
    userAgent: params.userAgent,
  };
  let last;
  for (const name of providerOrder()) {
    const apiKey = keys[name];
    if (!apiKey) continue;
    try {
      if (name === 'capsolver') {
        const taskId = await capsolverCreate(apiKey, {
          type: 'ReCaptchaV2TaskProxyLess',
          websiteURL: payload.websiteURL,
          websiteKey: payload.siteKey,
          userAgent: payload.userAgent,
        });
        const sol = await capsolverPoll(apiKey, taskId);
        return { provider: name, solution: { gRecaptchaResponse: sol.gRecaptchaResponse } };
      }
      if (name === 'twocaptcha') {
        const q = new URLSearchParams({
          key: apiKey, method: 'userrecaptcha', json: '1', googlekey: siteKey, pageurl: payload.websiteURL,
        });
        const created = await fetch(`https://2captcha.com/in.php?${q}`).then((r) => r.json());
        if (+created.status !== 1) throw new Error(created.request || '2Captcha in.php');
        const t0 = Date.now();
        while (Date.now() - t0 < 120000) {
          await sleep(5000);
          const res = await fetch(`https://2captcha.com/res.php?key=${encodeURIComponent(apiKey)}&action=get&id=${created.request}&json=1`).then((r) => r.json());
          if (+res.status === 1) return { provider: name, solution: { gRecaptchaResponse: res.request } };
          if (res.request !== 'CAPCHA_NOT_READY') throw new Error(res.request);
        }
        throw new Error('2Captcha timeout');
      }
      if (name === 'nextcaptcha') {
        const created = await fetch('https://api.nextcaptcha.com/createTask', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientKey: apiKey,
            task: { type: 'ReCaptchaV2TaskProxyLess', websiteURL: payload.websiteURL, websiteKey: payload.siteKey },
          }),
        }).then((r) => r.json());
        if (created.errorId) throw new Error(created.errorDescription || created.errorCode);
        const sol = await pollJsonTask('https://api.nextcaptcha.com/getTaskResult', apiKey, created.taskId);
        return { provider: name, solution: { gRecaptchaResponse: sol.gRecaptchaResponse } };
      }
    } catch (e) {
      last = e;
      console.log(`[captcha] ${name} recaptcha: ${String(e.message || e).split('\n')[0]}`);
    }
  }
  throw last || new Error('reCAPTCHA solve failed');
}

module.exports = {
  collectKeys, hasAnySolverKey, providerOrder, solveGeeTest, solveRecaptchaV2,
};