'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ORIGIN, ActionError, validateContext, validateInputs, runAction } = require('../index');

const projectId = '11111111-1111-4111-8111-111111111111';
const deploymentId = '22222222-2222-4222-8222-222222222222';
const token = 'gzc_cli_fixture.payload.signature'; // Synthetic, never valid in production.
const event = {
  deleted: false, ref: 'refs/heads/main',
  repository: { full_name: 'owner/example' }
};
const context = {
  GITHUB_ACTIONS: 'true', GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_EVENT_NAME: 'push', GITHUB_REF_TYPE: 'branch',
  GITHUB_REF: 'refs/heads/main', GITHUB_REF_NAME: 'main',
  GITHUB_REPOSITORY: 'owner/example', 'INPUT_PROJECT-ID': projectId
};
const deployment = status => ({ deployment: { projectId, id: deploymentId, status } });
const reply = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'content-type': 'application/json' }
});
function mock(options = {}) {
  const writes = [], lines = [], seen = [];
  let clock = 100;
  const root = path.resolve(tmpdir(), 'genzcloud-action-fixture');
  const env = {
    ...context, INPUT_MODE: 'deploy', INPUT_TOKEN: token, INPUT_WAIT: 'true',
    GITHUB_EVENT_PATH: path.join(root, 'event.json'), GITHUB_OUTPUT: path.join(root, 'output.txt'),
    ...(options.env || {})
  };
  const deps = {
    env,
    read: async () => JSON.stringify(options.event || event),
    inspect: async () => ({ isFile: () => true }),
    write: async (_file, value) => writes.push(value),
    delay: async ms => { clock += ms; },
    now: () => clock,
    log: line => lines.push(line),
    fetcher: async (url, request) => {
      seen.push({ url, request });
      return options.fetcher ? options.fetcher(url, request) : reply(deployment('live'));
    }
  };
  return { deps, writes, lines, seen };
}

test('push context and explicit input validation', () => {
  assert.deepEqual(validateContext(context, event), { repo: 'owner/example', branch: 'main' });
  assert.equal(validateInputs(context).mode, 'validate');
  assert.throws(() => validateInputs({ ...context, INPUT_MODE: 'deploy' }), { code: 'AUTH_REQUIRED' });
  assert.throws(() => validateInputs({ ...context, INPUT_MODE: 'deploy', INPUT_TOKEN: 'ghp_not-a-genzcloud-token' }), { code: 'AUTH_REQUIRED' });
  assert.throws(() => validateInputs({ ...context, 'INPUT_PROJECT-ID': '../../admin' }), { code: 'INVALID_PROJECT' });
  assert.throws(() => validateInputs({ ...context, INPUT_WAIT: 'yes' }), { code: 'INVALID_WAIT' });
  assert.throws(() => validateInputs({ ...context, INPUT_MODE: 'auto' }), { code: 'INVALID_MODE' });
});
test('real runtime entry validates a push without credentials or network', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'genzcloud-action-test-'));
  try {
    const eventPath = path.join(dir, 'event.json');
    const output = path.join(dir, 'output.txt');
    await writeFile(eventPath, JSON.stringify(event));
    await writeFile(output, '');
    const env = {
      ...context, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output,
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot || 'C:\\Windows' } : {})
    };
    const child = spawnSync(process.execPath, [path.join(__dirname, '..', 'index.js')], { env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /No network request or deployment/);
    assert.equal(await readFile(output, 'utf8'), 'status=validated\n');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('validate mode performs no fetch or token handling', async () => {
  const m = mock({ env: { INPUT_MODE: 'validate', INPUT_TOKEN: 'unused' }, fetcher: () => assert.fail('validation made an HTTP request') });
  assert.deepEqual(await runAction(m.deps), { status: 'validated' });
  assert.deepEqual(m.writes, ['status=validated\n']);
  assert.equal(m.seen.length, 0);
});
test('PR, fork context, tag, wrong server and branch deletion always refused', async () => {
  for (const env of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_EVENT_NAME: 'pull_request_target' },
    { GITHUB_REF_TYPE: 'tag' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_SERVER_URL: 'https://other.example' },
    { GITHUB_REPOSITORY: 'another/repo' },
    { GITHUB_REF_NAME: 'bad branch' }
  ]) {
    const m = mock({ env });
    await assert.rejects(runAction(m.deps), ActionError);
    assert.equal(m.seen.length, 0);
  }
  const deleted = mock({ event: { ...event, deleted: true } });
  await assert.rejects(runAction(deleted.deps), { code: 'INVALID_EVENT' });
  assert.equal(deleted.seen.length, 0);
});
test('deploy submits only same-repo and same-branch with matching Origin, then polls', async () => {
  let counter = 0;
  const m = mock({ fetcher: () => counter++ === 0 ? reply(deployment('queued'), 202) : reply(deployment('live')) });
  assert.equal((await runAction(m.deps)).status, 'live');
  const [post, get] = m.seen;
  assert.equal(post.url, ORIGIN + '/api/projects/' + projectId + '/deployments/github');
  assert.equal(post.request.method, 'POST');
  assert.equal(post.request.headers.origin, ORIGIN);
  assert.equal(post.request.headers.authorization, 'Bearer ' + token);
  assert.equal(post.request.redirect, 'manual');
  assert.deepEqual(JSON.parse(post.request.body), { repo: 'owner/example', branch: 'main' });
  assert.equal(get.url, ORIGIN + '/api/projects/' + projectId + '/deployments/' + deploymentId);
  assert.equal(get.request.method, 'GET');
  assert.deepEqual(m.writes, ['deployment-id=' + deploymentId + '\n', 'status=live\n']);
  assert(!m.lines.join('\n').includes(token));
});
test('wait=false returns accepted queue only, not an assertion of live status', async () => {
  const m = mock({ env: { INPUT_WAIT: 'false' }, fetcher: () => reply(deployment('queued'), 202) });
  assert.equal((await runAction(m.deps)).status, 'queued');
  assert.equal(m.seen.length, 1);
  assert.deepEqual(m.writes, ['deployment-id=' + deploymentId + '\n', 'status=queued\n']);
});
test('expired auth and rate limit fail without echo or retry', async () => {
  for (const [status, code] of [[401, 'UNAUTHENTICATED'], [429, 'RATE_LIMIT'], [403, 'FORBIDDEN']]) {
    const m = mock({ fetcher: () => reply({ error: { message: token } }, status) });
    await assert.rejects(runAction(m.deps), error => error.code === code && !String(error).includes(token));
    assert.equal(m.seen.length, 1);
    assert.equal(m.writes.length, 0);
    assert(!m.lines.join('\n').includes(token));
  }
});
test('redirect and non-JSON response are blocked', async () => {
  const redirected = mock({ fetcher: () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example' } }) });
  await assert.rejects(runAction(redirected.deps), { code: 'REDIRECT' });
  assert.equal(redirected.seen.length, 1);
  assert.equal(redirected.seen[0].request.redirect, 'manual');
  const nonJson = mock({ fetcher: () => new Response('verify', { status: 200, headers: { 'content-type': 'text/html' } }) });
  await assert.rejects(runAction(nonJson.deps), { code: 'NON_JSON' });
});
test('server output injection and wrong project response are blocked or sanitized', async () => {
  const malicious = mock({ env: { INPUT_WAIT: 'false' }, fetcher: () => reply(deployment('live\nsecret=stolen')) });
  const result = await runAction(malicious.deps);
  assert.equal(result.status, 'unknown');
  assert(malicious.writes.includes('status=unknown\n'));
  const wrongProject = mock({ fetcher: () => reply({ deployment: { projectId: deploymentId, id: deploymentId, status: 'live' } }) });
  await assert.rejects(runAction(wrongProject.deps), { code: 'INVALID_RESPONSE' });
  assert.equal(wrongProject.writes.length, 0);
});
test('non-live terminal status fails and still exposes the accepted deployment ID', async () => {
  const m = mock({ fetcher: () => reply(deployment('failed'), 202) });
  await assert.rejects(runAction(m.deps), { code: 'DEPLOYMENT_FAILED' });
  assert.deepEqual(m.writes, ['deployment-id=' + deploymentId + '\n', 'status=failed\n']);
});
test('bounded wait does not cancel or repeatedly submit a POST', async () => {
  const m = mock({ fetcher: () => reply(deployment('building')) });
  await assert.rejects(runAction(m.deps), { code: 'WAIT_TIMEOUT' });
  assert.equal(m.seen.filter(r => r.request.method === 'POST').length, 1);
  assert(m.seen.length < 230);
  assert(m.writes.includes('status=building\n'));
});
test('missing output file stops before any mutation', async () => {
  const m = mock({ env: { GITHUB_OUTPUT: '' } });
  await assert.rejects(runAction(m.deps), { code: 'OUTPUT_FILE' });
  assert.equal(m.seen.length, 0);
});
