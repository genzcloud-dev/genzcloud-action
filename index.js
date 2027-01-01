'use strict';

const { readFile, appendFile, stat } = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const ORIGIN = 'https://genzcloud.site';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPED = /^gzc_cli_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/;
const KNOWN = new Set(['queued', 'building', 'deploying', 'live', 'failed', 'canceled', 'rolled_back', 'stopped']);
const TERMINAL = new Set(['live', 'failed', 'canceled', 'rolled_back', 'stopped']);
const WAIT_LIMIT_MS = 15 * 60 * 1000;
const POLL_MS = 4000;

class ActionError extends Error {
  constructor(code, message) { super(message); this.name = 'GenzcloudActionError'; this.code = code; }
}
function fail(code, message) { throw new ActionError(code, message); }
function validateContext(env, event) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_SERVER_URL !== 'https://github.com' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF_TYPE !== 'branch') {
    fail('UNSAFE_EVENT', 'Only branch push events on github.com are supported. Pull requests, tags, and other events are refused.');
  }
  const repo = env.GITHUB_REPOSITORY;
  const branch = env.GITHUB_REF_NAME;
  if (typeof repo !== 'string' || repo.length > 200 || !REPO.test(repo) ||
      typeof branch !== 'string' || !BRANCH.test(branch) ||
      env.GITHUB_REF !== 'refs/heads/' + branch) {
    fail('INVALID_CONTEXT', 'Invalid push repository or branch context.');
  }
  if (!event || event.deleted !== false || event.ref !== env.GITHUB_REF ||
      event.repository?.full_name !== repo) {
    fail('INVALID_EVENT', 'Push payload does not match this branch and repository, or the branch was deleted.');
  }
  return { repo, branch };
}
function validateInputs(env) {
  const projectId = String(env['INPUT_PROJECT-ID'] ?? '').trim();
  if (!UUID.test(projectId)) fail('INVALID_PROJECT', 'An existing GENZCLOUD project UUID is required.');
  const mode = String(env.INPUT_MODE ?? 'validate').trim();
  if (!['validate', 'deploy'].includes(mode)) fail('INVALID_MODE', 'Mode must be validate or deploy.');
  const wait = String(env.INPUT_WAIT ?? 'true').trim();
  if (!['true', 'false'].includes(wait)) fail('INVALID_WAIT', 'Wait must be true or false.');
  if (mode === 'validate') return { projectId, mode, wait: wait === 'true' };
  const token = env.INPUT_TOKEN;
  if (typeof token !== 'string' || token.length > 4096 || !SCOPED.test(token)) {
    fail('AUTH_REQUIRED', 'Deploy mode requires an existing authorized CLI-scoped GENZCLOUD session token. A GitHub token or browser token is not accepted.');
  }
  return { projectId, mode, wait: wait === 'true', token };
}
function deploymentOf(result, projectId, expectedId) {
  const dep = result?.deployment;
  if (!dep || typeof dep.id !== 'string' || !UUID.test(dep.id) ||
      typeof dep.status !== 'string' || (dep.projectId !== undefined && dep.projectId !== projectId) ||
      (expectedId !== undefined && dep.id !== expectedId)) {
    fail('INVALID_RESPONSE', 'Unexpected deployment response. Check the dashboard before retrying.');
  }
  return { id: dep.id, status: KNOWN.has(dep.status) ? dep.status : 'unknown' };
}
async function request(token, route, { method = 'GET', json, timeout = 30000, fetcher = globalThis.fetch } = {}) {
  const headers = {
    accept: 'application/json',
    authorization: 'Bearer ' + token,
    'user-agent': 'genzcloud-action/0.1.0'
  };
  const options = { method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout) };
  if (method !== 'GET') headers.origin = ORIGIN;
  if (json !== undefined) {
    headers['content-type'] = 'application/json';
    options.body = JSON.stringify(json);
  }
  let response;
  try { response = await fetcher(ORIGIN + '/api' + route, options); }
  catch { fail('NETWORK_ERROR', 'GENZCLOUD could not be reached. Check the system status and dashboard before retrying.'); }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    fail('REDIRECT', 'Unexpected API redirect; credentials were not forwarded.');
  }
  if (!response.ok) {
    // Avoid logging server error text, headers, URLs, body, tokens, or raw errors.
    await response.body?.cancel().catch(() => {});
    switch (response.status) {
      case 401: fail('UNAUTHENTICATED', 'Session missing, revoked, or expired. CLI-scoped sessions are short-lived; obtain an authorized replacement through the official flow if available.');
      case 403: fail('FORBIDDEN', 'GENZCLOUD did not permit this deployment. Check approval, project ownership, GitHub connection and required verification.');
      case 404: fail('NOT_FOUND', 'GENZCLOUD project or deployment was not found.');
      case 429: fail('RATE_LIMIT', 'GENZCLOUD rate limit reached. Wait and inspect the dashboard; requests are not automatically retried.');
      default: fail('HTTP_ERROR', 'GENZCLOUD rejected the request. Check the dashboard before retrying.');
    }
  }
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
    await response.body?.cancel().catch(() => {});
    fail('NON_JSON', 'Expected a JSON API response. Browser verification cannot be bypassed.');
  }
  try { return await response.json(); } catch { fail('INVALID_RESPONSE', 'Invalid API response. Check the dashboard before retrying.'); }
}
async function loadEvent(env, read = readFile) {
  if (typeof env.GITHUB_EVENT_PATH !== 'string' || !path.isAbsolute(env.GITHUB_EVENT_PATH)) {
    fail('INVALID_EVENT', 'GitHub push event file is unavailable.');
  }
  let event;
  try { event = JSON.parse(await read(env.GITHUB_EVENT_PATH, 'utf8')); }
  catch { fail('INVALID_EVENT', 'GitHub push event payload could not be read.'); }
  return event;
}
async function outputFile(env, inspect = stat) {
  if (typeof env.GITHUB_OUTPUT !== 'string' || !path.isAbsolute(env.GITHUB_OUTPUT)) {
    fail('OUTPUT_FILE', 'GitHub output file is unavailable.');
  }
  let info;
  try { info = await inspect(env.GITHUB_OUTPUT); } catch { fail('OUTPUT_FILE', 'GitHub output file is unavailable.'); }
  if (!info.isFile()) fail('OUTPUT_FILE', 'GitHub output destination must be a file.');
  return env.GITHUB_OUTPUT;
}
async function writeOutput(file, name, value, write = appendFile) {
  if (name === 'deployment-id' && !UUID.test(value)) fail('OUTPUT_VALUE', 'Invalid deployment output.');
  if (name === 'status' && value !== 'validated' && value !== 'unknown' && !KNOWN.has(value)) {
    fail('OUTPUT_VALUE', 'Invalid status output.');
  }
  if (!['deployment-id', 'status'].includes(name)) fail('OUTPUT_VALUE', 'Unsupported output.');
  try { await write(file, name + '=' + value + '\n', 'utf8'); }
  catch { fail('OUTPUT_FILE', 'Could not write GitHub output. Check the dashboard before retrying.'); }
}

/** Runtime entry point. The only deployment endpoint is for an existing, already connected project. */
async function runAction({
  env = process.env,
  fetcher = globalThis.fetch,
  read = readFile,
  inspect = stat,
  write = appendFile,
  delay = sleep,
  now = Date.now,
  log = console.log
} = {}) {
  // Check event kind before touching auth, even if secrets exist in a PR-triggered workflow.
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_SERVER_URL !== 'https://github.com' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REF_TYPE !== 'branch') {
    fail('UNSAFE_EVENT', 'Only branch push events on github.com are supported. Pull requests, tags, and other events are refused.');
  }
  const context = validateContext(env, await loadEvent(env, read));
  const { projectId, mode, wait, token } = validateInputs(env);
  const output = await outputFile(env, inspect);
  if (mode === 'validate') {
    await writeOutput(output, 'status', 'validated', write);
    log('GENZCLOUD: push context and project ID format validated. No network request or deployment was made.');
    return { status: 'validated' };
  }
  const route = '/projects/' + projectId + '/deployments';
  let deployment = deploymentOf(await request(token, route + '/github', {
    method: 'POST', json: context, timeout: 120000, fetcher
  }), projectId);
  await writeOutput(output, 'deployment-id', deployment.id, write);
  log('GENZCLOUD: deployment accepted. Monitor its status in the dashboard.');
  if (!wait) {
    await writeOutput(output, 'status', deployment.status, write);
    return deployment;
  }
  const deadline = now() + WAIT_LIMIT_MS;
  try {
    while (!TERMINAL.has(deployment.status)) {
      const remaining = deadline - now();
      if (remaining <= 0) fail('WAIT_TIMEOUT', 'Deployment wait expired. This does not cancel the deployment; check its status before retrying.');
      await delay(Math.min(POLL_MS, remaining));
      const nextRemaining = deadline - now();
      if (nextRemaining <= 0) fail('WAIT_TIMEOUT', 'Deployment wait expired. This does not cancel the deployment; check its status before retrying.');
      deployment = deploymentOf(await request(token, route + '/' + deployment.id, {
        timeout: Math.max(1, Math.min(30000, nextRemaining)), fetcher
      }), projectId, deployment.id);
    }
  } catch (error) {
    await writeOutput(output, 'status', deployment.status, write);
    throw error;
  }
  await writeOutput(output, 'status', deployment.status, write);
  if (deployment.status !== 'live') {
    fail('DEPLOYMENT_FAILED', 'Deployment reached a non-live terminal state. Inspect the GENZCLOUD dashboard.');
  }
  log('GENZCLOUD: deployment is live.');
  return deployment;
}

if (require.main === module) {
  runAction().catch(error => {
    // No raw error stack or error objects are emitted; messages above are constants.
    console.error('GENZCLOUD: ' + (error instanceof ActionError ? error.message : 'Unexpected action error. Check the dashboard before retrying.'));
    process.exitCode = 1;
  });
}
module.exports = { ORIGIN, ActionError, validateContext, validateInputs, deploymentOf, runAction };
