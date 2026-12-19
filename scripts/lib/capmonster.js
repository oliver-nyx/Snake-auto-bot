// CapMonster Cloud REST client (createTask / getTaskResult).
'use strict';

const API = 'https://api.capmonster.cloud';

async function post(path, body) {
  const res = await fetch(`${API}/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`CapMonster HTTP ${res.status}`);
  return res.json();
}

async function createTask(clientKey, task) {
  const data = await post('createTask', { clientKey, task });
  if (data.errorId) throw new Error(data.errorCode || `CapMonster createTask error ${data.errorId}`);
  return data.taskId;
}

async function waitTaskResult(clientKey, taskId, timeoutMs = 120000, pollMs = 2000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await new Promise((r) => setTimeout(r, pollMs));
    const data = await post('getTaskResult', { clientKey, taskId });
    if (data.errorId) throw new Error(data.errorCode || `CapMonster getTaskResult error ${data.errorId}`);
    if (data.status === 'ready') return data.solution;
    if (data.status !== 'processing') throw new Error(`CapMonster unexpected status: ${data.status}`);
  }
  throw new Error('CapMonster solve timed out');
}

// GeeTest v3 (gt+challenge) or v4 (gt = captcha_id, version 4, slide riskType).
async function solveGeeTest(clientKey, { websiteURL, gt, challenge, version, geetestApiServerSubdomain, initParameters, userAgent }) {
  const task = { type: 'GeeTestTask', websiteURL, gt };
  if (userAgent) task.userAgent = userAgent;
  if (version === 4) {
    task.version = 4;
    task.initParameters = initParameters || { riskType: 'slide' };
  } else {
    if (!challenge) throw new Error('GeeTest v3 requires a challenge');
    task.challenge = challenge;
    if (geetestApiServerSubdomain) task.geetestApiServerSubdomain = geetestApiServerSubdomain;
  }
  const taskId = await createTask(clientKey, task);
  return waitTaskResult(clientKey, taskId);
}

module.exports = { solveGeeTest, createTask, waitTaskResult };