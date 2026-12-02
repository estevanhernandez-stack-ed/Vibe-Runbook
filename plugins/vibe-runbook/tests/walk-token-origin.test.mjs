// Review X4-4 (2026-12-01). `walk --env X` read VIBE_RUNBOOK_X_TOKEN and
// attached it as a bearer header to every url it probed. Those urls come from
// `.vibe-runbook/config.json`, keyed by claim id with no environment in the
// key, so a url recorded under one environment (or one that arrived with a
// cloned repo) received another environment's token: `:author --env local`
// records http://127.0.0.1:3000/..., then `:walk --env prod` sends the
// production token to localhost over plain HTTP. `:author` was fixed for this
// on 2026-08-14 (compose.mjs, sameOrigin); the walk had no such check.
//
// Every token in this file is an obvious dummy and every fetch is a fake. The
// subprocess tests at the bottom point at a loopback port nothing listens on,
// the same way cli.test.mjs does: a refused connection and no packet that
// leaves the machine.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWalk, makeProbe, walkProbe } from '../engine/cli.mjs';

const cli = fileURLToPath(new URL('../engine/cli.mjs', import.meta.url));
const pluginDir = fileURLToPath(new URL('..', import.meta.url));

const DUMMY_TOKEN = 'dummy-token-not-a-secret';
const PROD = 'https://prod.example.invalid';
const LOCAL = 'http://127.0.0.1:3000';

// A manifest in the shape vibe-access writes, carrying only what the walk
// reads from it: the base url per environment.
function project({ baseUrls } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'vrb-token-origin-'));
  if (baseUrls) {
    writeFileSync(
      join(d, 'agent-access.json'),
      JSON.stringify({ schemaVersion: 1, app: 'demo-app', adapter: 'none', baseUrls, affordances: [] }),
    );
  }
  return d;
}

function statusClaim(id) {
  return {
    id, shape: 'status-assertion', venue: 'executable', text: 'the health route answers 200',
    cost: { raw: null, count: null }, verdict: null, evidence: null, checkedAt: null,
    source: { file: 'runbook.md', line: 1 },
  };
}

function recordingFetch(seen) {
  return async (url, init) => {
    seen.push({ url, authorization: init?.headers?.Authorization, init });
    return { status: 200 };
  };
}

test('makeProbe sends no Authorization header to a url its token is not allowed to reach', async () => {
  const seen = [];
  const probe = makeProbe(DUMMY_TOKEN, recordingFetch(seen), (url) => url.startsWith(PROD));

  await probe(`${PROD}/health`);
  await probe(`${LOCAL}/health`);

  expect(seen[0].authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  expect(seen[1].authorization).toBeUndefined();
  expect(JSON.stringify(seen[1].init.headers)).not.toContain(DUMMY_TOKEN);
});

test('walk --env prod: the token reaches a url on prod\'s own origin and is withheld from a url recorded under another environment', async () => {
  const root = project({ baseUrls: { dev: LOCAL, prod: PROD } });
  const seen = [];
  const { baseUrl, probeUrl, tokenNote } = walkProbe({
    root, env: 'prod', token: DUMMY_TOKEN, fetchImpl: recordingFetch(seen),
  });
  expect(baseUrl).toBe(PROD);

  // c-001 is what `:author --env dev` leaves behind; c-002 belongs to prod.
  const config = { urls: { 'c-001': `${LOCAL}/health`, 'c-002': `${PROD}/health` } };
  const walked = await runWalk(
    { claims: [statusClaim('c-001'), statusClaim('c-002')] },
    config,
    { runCommand: () => {}, probeUrl, tokenNote },
  );

  const local = seen.find((s) => s.url === `${LOCAL}/health`);
  const prod = seen.find((s) => s.url === `${PROD}/health`);
  expect(local.authorization).toBeUndefined();
  expect(JSON.stringify(local.init.headers)).not.toContain(DUMMY_TOKEN);
  expect(prod.authorization).toBe(`Bearer ${DUMMY_TOKEN}`);

  // The claim that was probed without the token says so, where the reader
  // looks: in its evidence. The one that carried it says nothing extra.
  expect(walked[0].verdict).toBe('PASS');
  expect(walked[0].evidence).toMatch(/token withheld/);
  expect(walked[0].evidence).toMatch(/"prod"/);
  expect(walked[0].evidence).toContain(`${LOCAL}/health -> 200`);
  expect(walked[1].verdict).toBe('PASS');
  expect(walked[1].evidence).not.toMatch(/token withheld/);
  expect(JSON.stringify(walked)).not.toContain(DUMMY_TOKEN);
});

test('no base url configured for the named environment: the token is sent nowhere', async () => {
  // No manifest at all, and a manifest that knows other environments only.
  for (const root of [project(), project({ baseUrls: { dev: LOCAL } })]) {
    const seen = [];
    const { baseUrl, probeUrl, tokenNote } = walkProbe({
      root, env: 'prod', token: DUMMY_TOKEN, fetchImpl: recordingFetch(seen),
    });
    expect(baseUrl).toBe('');

    const config = { urls: { 'c-001': `${LOCAL}/health`, 'c-002': `${PROD}/health` } };
    const walked = await runWalk(
      { claims: [statusClaim('c-001'), statusClaim('c-002')] },
      config,
      { runCommand: () => {}, probeUrl, tokenNote },
    );

    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.authorization).toBeUndefined();
      expect(JSON.stringify(s.init.headers)).not.toContain(DUMMY_TOKEN);
    }
    for (const c of walked) expect(c.evidence).toMatch(/token withheld: no base url is configured for "prod"/);
  }
});

test('the origin is compared, not the string: a look-alike host, another port or another scheme gets no token', async () => {
  const root = project({ baseUrls: { dev: LOCAL, prod: `${PROD}/` } });
  const seen = [];
  const { probeUrl } = walkProbe({ root, env: 'prod', token: DUMMY_TOKEN, fetchImpl: recordingFetch(seen) });

  const carried = [`${PROD}/health`, `${PROD}:443/deep/path?x=1`];
  const withheld = [
    'http://prod.example.invalid/health', // same host, plain http
    `${PROD}:8443/health`, // same host, another port
    `${PROD}.attacker.invalid/health`, // the base url as a prefix of another host
    'https://prod.example.invalid@attacker.invalid/health', // the base host as userinfo
    'https://attacker.invalid/?next=https://prod.example.invalid', // the base url in a query
    'not a url',
  ];
  for (const url of [...carried, ...withheld]) await probeUrl(url);

  for (const url of carried) {
    expect(seen.find((s) => s.url === url).authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  }
  for (const url of withheld) {
    expect(seen.find((s) => s.url === url).authorization).toBeUndefined();
  }
});

test('a manifest that cannot be read configures no base url, so the token is sent nowhere', async () => {
  const root = project();
  writeFileSync(join(root, 'agent-access.json'), 'null');
  const seen = [];
  const { baseUrl, probeUrl } = walkProbe({ root, env: 'prod', token: DUMMY_TOKEN, fetchImpl: recordingFetch(seen) });

  await probeUrl(`${PROD}/health`);
  expect(baseUrl).toBe('');
  expect(seen[0].authorization).toBeUndefined();
});

// The real CLI, in a subprocess, so the wiring in the `walk` branch itself is
// under test and not only the functions it calls. The note in a claim's
// evidence and the decision to attach the header come from the same closure
// (walkProbe), so the note appearing here is the CLI saying it withheld the
// token for that url.
const REFUSED = 'http://127.0.0.1:1';

function walkCli({ baseUrls }) {
  const root = project({ baseUrls });
  mkdirSync(join(root, '.vibe-runbook', 'state'), { recursive: true });
  const state = {
    schemaVersion: '1.0.0',
    runbook: 'runbook.md',
    coverage: { extracted: 1, markedBlocks: 1, totalBlocks: 1, confidence: 'high', guidance: null },
    claims: [statusClaim('c-001')],
  };
  writeFileSync(join(root, '.vibe-runbook', 'state', 'claims.json'), JSON.stringify(state, null, 2));
  writeFileSync(
    join(root, '.vibe-runbook', 'config.json'),
    JSON.stringify({ urls: { 'c-001': `${REFUSED}/health` } }, null, 2),
  );

  const out = execFileSync('node', [cli, 'walk', '--env', 'prod', '--project', root], {
    cwd: pluginDir,
    encoding: 'utf8',
    env: { ...process.env, VIBE_RUNBOOK_PROD_TOKEN: DUMMY_TOKEN },
    timeout: 20_000,
  });
  const written = readFileSync(join(root, '.vibe-runbook', 'state', 'claims.json'), 'utf8');
  return { out, written, claim: JSON.parse(written).claims[0] };
}

test('cli walk --env prod withholds the token from a url on another environment\'s origin, and says so on the claim', () => {
  const { out, written, claim } = walkCli({ baseUrls: { dev: REFUSED, prod: PROD } });

  expect(claim.evidence).toMatch(/token withheld: not on the "prod" environment's origin/);
  expect(out).toMatch(/token withheld/);
  expect(out).not.toMatch(/no base url is configured/);
  expect(out).not.toContain(DUMMY_TOKEN);
  expect(written).not.toContain(DUMMY_TOKEN);
});

test('cli walk --env prod with no base url for prod says the token was sent nowhere', () => {
  const { out, written, claim } = walkCli({ baseUrls: undefined });

  expect(out).toMatch(/no base url is configured for environment "prod"/);
  expect(out).toMatch(/token was sent nowhere/);
  expect(claim.evidence).toMatch(/token withheld: no base url is configured for "prod"/);
  expect(out).not.toContain(DUMMY_TOKEN);
  expect(written).not.toContain(DUMMY_TOKEN);
});

test('cli walk --env prod against a url on prod\'s own origin reports no withheld token', () => {
  const { out, claim } = walkCli({ baseUrls: { dev: 'http://localhost:5001', prod: REFUSED } });

  expect(claim.evidence ?? '').not.toMatch(/token withheld/);
  expect(out).not.toMatch(/token withheld/);
  expect(out).not.toMatch(/no base url is configured/);
});
