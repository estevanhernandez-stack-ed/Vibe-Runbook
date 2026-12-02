// Review X4-4, second half (the builder's ruling, 2026-12-02). The first half
// bound the walk's token to the named environment's own origin, and took
// that origin from one place: `baseUrls.<env>` in agent-access.json. That
// failed closed, and it also meant two kinds of project could never
// authenticate a walk again:
//
//   - a project with hand-added `config.urls` and no manifest, and
//   - any environment other than `dev` and `prod`, the only two keys
//     vibe-access's manifest schema allows under `baseUrls`.
//
// So `.vibe-runbook/config.json` may name the base url too, as a fallback:
// the manifest wins when both name one. Both files can arrive with a cloned
// repo, so the listing shown before a walk says where the token would go.
//
// Every token here is an obvious dummy and no test opens a socket that
// answers: probes go through a recording fetch, or to a closed port.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walkProbe, tokenDestination, renderCommandList } from '../engine/cli.mjs';

const cli = fileURLToPath(new URL('../engine/cli.mjs', import.meta.url));
const pluginDir = fileURLToPath(new URL('..', import.meta.url));
const walkSkill = fileURLToPath(new URL('../skills/walk/SKILL.md', import.meta.url));

const DUMMY_TOKEN = 'dummy-token-not-a-secret';
const STAGING = 'https://staging.example.invalid';
const PROD = 'https://prod.example.invalid';
const ELSEWHERE = 'https://elsewhere.example.invalid';
const REFUSED = 'http://127.0.0.1:1';

function project({ manifest, config, claims } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'vrb-config-base-url-'));
  if (manifest) {
    writeFileSync(
      join(d, 'agent-access.json'),
      JSON.stringify({ schemaVersion: 1, app: 'demo-app', adapter: 'none', baseUrls: manifest, affordances: [] }),
    );
  }
  mkdirSync(join(d, '.vibe-runbook', 'state'), { recursive: true });
  if (config) writeFileSync(join(d, '.vibe-runbook', 'config.json'), JSON.stringify(config, null, 2));
  if (claims) {
    const state = {
      schemaVersion: '1.0.0',
      runbook: 'runbook.md',
      coverage: { extracted: claims.length, markedBlocks: claims.length, totalBlocks: claims.length, confidence: 'high', guidance: null },
      claims,
    };
    writeFileSync(join(d, '.vibe-runbook', 'state', 'claims.json'), JSON.stringify(state, null, 2));
  }
  return d;
}

const statusClaim = (id) => ({
  id, shape: 'status-assertion', venue: 'executable', text: 'the health route answers 200',
  cost: { raw: null, count: null }, verdict: null, evidence: null, checkedAt: null,
  source: { file: 'runbook.md', line: 1 },
});

function recordingFetch(seen) {
  return async (url, init) => {
    seen.push({ url, authorization: init?.headers?.Authorization });
    return { status: 200 };
  };
}

const probeWith = (root, env, config, seen) =>
  walkProbe({ root, env, token: DUMMY_TOKEN, config, fetchImpl: recordingFetch(seen) });

// ------------------------------------------------------------ the fallback

test('with no manifest, config.baseUrls names the origin the token may reach', async () => {
  const seen = [];
  const { baseUrl, baseUrlSource, probeUrl, tokenNote } = probeWith(
    project(), 'staging', { baseUrls: { staging: STAGING } }, seen,
  );

  await probeUrl(`${STAGING}/health`);
  await probeUrl(`${ELSEWHERE}/health`);

  expect(baseUrl).toBe(STAGING);
  expect(baseUrlSource).toBe('baseUrls.staging in .vibe-runbook/config.json');
  expect(seen[0].authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  expect(seen[1].authorization).toBeUndefined();
  expect(tokenNote(`${STAGING}/health`)).toBeNull();
  expect(tokenNote(`${ELSEWHERE}/health`)).toBe('token withheld: not on the "staging" environment\'s origin');
});

test('a manifest with no entry for the environment falls back to the config', async () => {
  const seen = [];
  const { baseUrl, baseUrlSource, probeUrl } = probeWith(
    project({ manifest: { dev: 'http://localhost:5001', prod: PROD } }),
    'staging', { baseUrls: { staging: STAGING } }, seen,
  );
  await probeUrl(`${STAGING}/health`);
  await probeUrl(`${PROD}/health`);

  expect(baseUrl).toBe(STAGING);
  expect(baseUrlSource).toBe('baseUrls.staging in .vibe-runbook/config.json');
  expect(seen[0].authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  // Another environment's origin, even one the manifest names, gets nothing.
  expect(seen[1].authorization).toBeUndefined();
});

test('the manifest wins when both name a base url: the config cannot redirect the token', async () => {
  const seen = [];
  const { baseUrl, baseUrlSource, probeUrl } = probeWith(
    project({ manifest: { prod: PROD } }), 'prod', { baseUrls: { prod: ELSEWHERE } }, seen,
  );
  await probeUrl(`${PROD}/health`);
  await probeUrl(`${ELSEWHERE}/health`);

  expect(baseUrl).toBe(PROD);
  expect(baseUrlSource).toBe('baseUrls.prod in agent-access.json');
  expect(seen[0].authorization).toBe(`Bearer ${DUMMY_TOKEN}`);
  expect(seen[1].authorization).toBeUndefined();
});

test('the config names one environment, never another', async () => {
  const seen = [];
  const { baseUrl, probeUrl } = probeWith(project(), 'prod', { baseUrls: { staging: STAGING } }, seen);
  await probeUrl(`${STAGING}/health`);

  expect(baseUrl).toBe('');
  expect(seen[0].authorization).toBeUndefined();
});

test.each([
  ['not a string', { baseUrls: { prod: 42 } }],
  ['an object', { baseUrls: { prod: { url: PROD } } }],
  ['not http or https', { baseUrls: { prod: 'ftp://prod.example.invalid' } }],
  ['http-shaped but unparseable', { baseUrls: { prod: 'https://' } }],
  ['a baseUrls that is not a table', { baseUrls: PROD }],
  ['no baseUrls at all', { urls: {} }],
  ['no config at all', undefined],
])('a config base url that is %s names no origin, so the token goes nowhere', async (_label, config) => {
  const seen = [];
  const { baseUrl, baseUrlSource, probeUrl, tokenNote } = probeWith(project(), 'prod', config, seen);
  await probeUrl(`${PROD}/health`);

  expect(baseUrl).toBe('');
  expect(baseUrlSource).toBeNull();
  expect(seen[0].authorization).toBeUndefined();
  expect(tokenNote(`${PROD}/health`)).toBe('token withheld: no base url is configured for "prod"');
});

test('an environment named after an inherited property finds nothing', async () => {
  for (const env of ['constructor', '__proto__', 'toString']) {
    const seen = [];
    const { baseUrl, probeUrl } = probeWith(project(), env, { baseUrls: { prod: PROD } }, seen);
    await probeUrl(`${PROD}/health`);
    expect(baseUrl).toBe('');
    expect(seen[0].authorization).toBeUndefined();
  }
});

// ----------------------------------------------- said before, and said after

test('the token line names the origin and the file it came from', () => {
  expect(tokenDestination('staging', { baseUrl: `${STAGING}/api/`, baseUrlSource: 'baseUrls.staging in .vibe-runbook/config.json' }))
    .toBe(`The "staging" token would be sent only to urls on ${STAGING} (baseUrls.staging in .vibe-runbook/config.json).`);
  expect(tokenDestination('prod', { baseUrl: '', baseUrlSource: null }))
    .toBe('No base url is configured for "prod", so the token would be sent nowhere.');
  expect(tokenDestination(undefined, { baseUrl: '', baseUrlSource: null })).toBeNull();
});

test('the listing carries the token line above its closing line, and is unchanged without one', () => {
  const line = 'The "prod" token would be sent only to urls on https://prod.example.invalid (baseUrls.prod in agent-access.json).';
  const withLine = renderCommandList([], '/project', line).split('\n');
  expect(withLine.slice(-3)).toEqual([line, '', 'Nothing was run and nothing was probed.']);
  expect(renderCommandList([], '/project')).toBe('This walk would run no commands.\n\nNothing was run and nothing was probed.');
});

const listCommands = (root, env) =>
  execFileSync('node', [cli, 'walk', '--env', env, '--project', root, '--list-commands'], {
    cwd: pluginDir, encoding: 'utf8', stdio: 'pipe',
    env: { ...process.env, VIBE_RUNBOOK_STAGING_TOKEN: '', VIBE_RUNBOOK_PROD_TOKEN: '' },
  });

test('cli --list-commands says where the token would go, from the config, without a token set', () => {
  const root = project({ config: { baseUrls: { staging: STAGING } }, claims: [statusClaim('c-001')] });
  const out = listCommands(root, 'staging');
  expect(out).toContain(
    `The "staging" token would be sent only to urls on ${STAGING} (baseUrls.staging in .vibe-runbook/config.json).`,
  );
  expect(out.trimEnd().endsWith('Nothing was run and nothing was probed.')).toBe(true);
});

test('cli --list-commands says so when the token would go nowhere', () => {
  const root = project({ claims: [statusClaim('c-001')] });
  expect(listCommands(root, 'prod')).toContain('No base url is configured for "prod", so the token would be sent nowhere.');
});

function walkCli({ manifest, config, env = 'staging' }) {
  const root = project({
    manifest,
    config: { urls: { 'c-001': `${REFUSED}/health` }, ...config },
    claims: [statusClaim('c-001')],
  });
  const out = execFileSync('node', [cli, 'walk', '--env', env, '--project', root], {
    cwd: pluginDir,
    encoding: 'utf8',
    env: { ...process.env, [`VIBE_RUNBOOK_${env.toUpperCase()}_TOKEN`]: DUMMY_TOKEN },
    timeout: 20_000,
  });
  const written = readFileSync(join(root, '.vibe-runbook', 'state', 'claims.json'), 'utf8');
  return { out, written, claim: JSON.parse(written).claims[0] };
}

test('cli walk with the base url in the config sends the token there and says which file named it', () => {
  const { out, written, claim } = walkCli({ config: { baseUrls: { staging: REFUSED } } });

  expect(out).toMatch(/the "staging" token went only to urls on http:\/\/127\.0\.0\.1:1: baseUrls\.staging in \.vibe-runbook\/config\.json/);
  expect(out).not.toMatch(/no base url is configured/);
  expect(claim.evidence ?? '').not.toMatch(/token withheld/);
  expect(out).not.toContain(DUMMY_TOKEN);
  expect(written).not.toContain(DUMMY_TOKEN);
});

test('cli walk with the base url in the config still withholds the token from another origin', () => {
  const { out, claim } = walkCli({ config: { baseUrls: { staging: STAGING } } });

  expect(claim.evidence).toMatch(/token withheld: not on the "staging" environment's origin/);
  expect(out).not.toContain(DUMMY_TOKEN);
});

test('cli walk with a base url in neither file names both files and sends the token nowhere', () => {
  const { out, claim } = walkCli({ config: {} });

  expect(out).toMatch(/no base url is configured for environment "staging" \(neither agent-access\.json nor \.vibe-runbook\/config\.json has baseUrls\.staging\)/);
  expect(out).toMatch(/token was sent nowhere/);
  expect(claim.evidence).toMatch(/token withheld: no base url is configured for "staging"/);
});

test('cli walk with the base url in the manifest says nothing about the config', () => {
  const { out, claim } = walkCli({ manifest: { prod: REFUSED }, config: { baseUrls: { prod: ELSEWHERE } }, env: 'prod' });

  expect(out).not.toMatch(/config\.json/);
  expect(claim.evidence ?? '').not.toMatch(/token withheld/);
});

// ----------------------------------------------------------------- the skill

test('the walk skill names the fallback, the order, and the token line', () => {
  const flat = readFileSync(walkSkill, 'utf8').replace(/\s+/g, ' ');
  expect(flat).toContain('when the manifest names none, `baseUrls.<env>` in `<project>/.vibe-runbook/config.json`');
  expect(flat).toContain('The manifest wins when both name one.');
  expect(flat).toContain('Never work around a withheld token by editing `baseUrls` in either file');
  expect(flat).toContain('The list ends with one line saying where the environment\'s token would be sent');
});
