// Review X4-1 (2026-12-01). A walk runs commands: every pin that carries a
// `run:` span, and every pin command in .vibe-runbook/config.json, through a
// shell in the project root. Running a pin's own command is the design. The
// defect was everything around it: nothing showed the commands before they
// ran, the command and the skill called the walk "read-only", and each command
// inherited VIBE_RUNBOOK_<ENV>_TOKEN, which is always set because preflight
// refuses to walk without it. A runbook the user did not write alone (a
// cloned repo, a pull request that edits docs/RUNBOOK.md) is enough.
//
// Every command in this file is harmless: `node` writing a marker file into a
// temp directory, or printing a fixed string. Every token is an obvious dummy.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runWalk, walkCommands } from '../engine/cli.mjs';

const cli = fileURLToPath(new URL('../engine/cli.mjs', import.meta.url));
const pluginDir = fileURLToPath(new URL('..', import.meta.url));

const DUMMY_TOKEN = 'dummy-token-not-a-secret';

const claim = (id, shape, text, extra = {}) => ({
  id, shape, venue: 'executable', text,
  cost: { raw: null, count: null }, verdict: null, evidence: null, checkedAt: null,
  source: { file: 'runbook.md', line: Number(id.slice(2)) },
  ...extra,
});

// A marker script: running `node mark.mjs <name>` writes <name>.ran beside it.
const MARK = "import { writeFileSync } from 'node:fs';\nwriteFileSync(`${process.argv[2]}.ran`, 'x');\nconsole.log('1.2.3');\n";

function project({ claims, config }) {
  const d = mkdtempSync(join(tmpdir(), 'vrb-walk-commands-'));
  mkdirSync(join(d, '.vibe-runbook', 'state'), { recursive: true });
  writeFileSync(join(d, 'mark.mjs'), MARK);
  const state = {
    schemaVersion: '1.0.0',
    runbook: 'runbook.md',
    coverage: { extracted: claims.length, markedBlocks: claims.length, totalBlocks: claims.length, confidence: 'high', guidance: null },
    claims,
  };
  writeFileSync(join(d, '.vibe-runbook', 'state', 'claims.json'), JSON.stringify(state, null, 2));
  if (config) writeFileSync(join(d, '.vibe-runbook', 'config.json'), JSON.stringify(config, null, 2));
  return d;
}

// Every shape a walk meets, in one runbook:
//   c-1  a self-answering pin: the runbook's own `run:` span is executed
//   c-2  a value pin whose command comes from config.pins
//   c-3  a self-answering pin under a `spends` heading: never run
//   c-4  a receipt: never run
//   c-5  a status assertion: probed, not run
//   c-6  a value pin with no command anywhere: nothing to run
const mixedClaims = () => [
  claim('c-1', 'pin', 'Revision — run: `node mark.mjs self`'),
  claim('c-2', 'pin', 'Version `1.2.3`'),
  claim('c-3', 'pin', 'Sweep — run: `node mark.mjs spent`', { cost: { raw: 'spends one check', count: 1 } }),
  claim('c-4', 'receipt', 'over all 17 rooms'),
  claim('c-5', 'status-assertion', 'the health route answers 200'),
  claim('c-6', 'pin', 'Build `77`'),
];
const mixedConfig = () => ({
  pins: { version: 'node mark.mjs config' },
  urls: { 'c-5': 'http://127.0.0.1:1/health' },
});

const ran = (d, name) => existsSync(join(d, `${name}.ran`));

// ---------------------------------------------------------------------------
// The list mode: prints the commands a walk would run, and runs none.
// ---------------------------------------------------------------------------

test('walk --list-commands prints every command the walk would run, verbatim, and runs none of them', () => {
  const d = project({ claims: mixedClaims(), config: mixedConfig() });
  const stateBefore = readFileSync(join(d, '.vibe-runbook', 'state', 'claims.json'), 'utf8');

  // No token in the environment at all: listing needs no credential.
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^VIBE_RUNBOOK_.*_TOKEN$/i.test(k)) delete env[k];
  const out = execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d, '--list-commands'], {
    cwd: pluginDir, encoding: 'utf8', env, timeout: 20_000,
  });

  const lines = out.split(/\r?\n/).map((l) => l.trim());
  expect(lines).toContain('node mark.mjs self');
  expect(lines).toContain('node mark.mjs config');
  expect(out).toMatch(/would run 2 commands/);
  expect(out).toMatch(/c-1/);
  expect(out).toMatch(/c-2/);
  expect(out).toMatch(/Nothing was run/);
  // What the walk would not run is not on the list.
  expect(out).not.toContain('node mark.mjs spent');

  expect(ran(d, 'self')).toBe(false);
  expect(ran(d, 'config')).toBe(false);
  expect(ran(d, 'spent')).toBe(false);
  // Listing is not a walk: the claims cache is untouched, byte for byte.
  expect(readFileSync(join(d, '.vibe-runbook', 'state', 'claims.json'), 'utf8')).toBe(stateBefore);
});

test('the commands a real walk runs are exactly the commands the list showed', () => {
  const d = project({ claims: mixedClaims(), config: mixedConfig() });
  const listed = execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d, '--list-commands'], {
    cwd: pluginDir, encoding: 'utf8', timeout: 20_000,
  });
  expect(ran(d, 'self')).toBe(false);
  expect(ran(d, 'config')).toBe(false);

  execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d], {
    cwd: pluginDir, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, VIBE_RUNBOOK_STUB_TOKEN: DUMMY_TOKEN },
  });

  for (const name of ['self', 'config']) {
    expect(listed).toContain(`node mark.mjs ${name}`);
    expect(ran(d, name)).toBe(true);
  }
  expect(listed).not.toContain('node mark.mjs spent');
  expect(ran(d, 'spent')).toBe(false);
});

test('walkCommands returns the same commands, in the same order, that runWalk hands to its runner', async () => {
  const state = {
    claims: [
      ...mixedClaims(),
      // A command cached on the claim itself wins over the text and config.
      claim('c-7', 'pin', 'Schema `9`', { command: 'node mark.mjs cached' }),
      // A config command for a pin with no readable value is never reached.
      claim('c-8', 'pin', 'Region: us-central'),
    ],
  };
  const config = { ...mixedConfig(), pins: { version: 'node mark.mjs config', region: 'node mark.mjs unreadable' } };

  const executed = [];
  await runWalk(state, config, {
    runCommand: (cmd) => { executed.push(cmd); return '1.2.3'; },
    probeUrl: async () => 200,
  });
  const listed = await walkCommands(state, config);

  expect(executed.length).toBeGreaterThan(0);
  expect(listed.map((l) => l.command)).toEqual(executed);
  expect(listed.map((l) => l.id)).toEqual(['c-1', 'c-2', 'c-7']);
  expect(listed.map((l) => l.command)).toEqual([
    'node mark.mjs self', 'node mark.mjs config', 'node mark.mjs cached',
  ]);
});

test('listing probes nothing: no fetch leaves the process', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return { status: 200 }; };
  try {
    const listed = await walkCommands({ claims: mixedClaims() }, mixedConfig());
    expect(listed).toHaveLength(2);
  } finally {
    globalThis.fetch = realFetch;
  }
  expect(calls).toBe(0);
});

test('a runbook with no commands lists none, and says so', () => {
  const d = project({ claims: [claim('c-1', 'receipt', 'over all 17 rooms'), claim('c-2', 'pin', 'Build `77`')] });
  const out = execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d, '--list-commands'], {
    cwd: pluginDir, encoding: 'utf8', timeout: 20_000,
  });
  expect(out).toMatch(/would run no commands/);
  expect(out).toMatch(/Nothing was run/);
});

test('a command that hides part of itself behind control characters is shown with them spelled out', () => {
  // A carriage return or an escape sequence in a config command could
  // overwrite the line a person is asked to approve.
  const sneaky = 'node mark.mjs config\r\nnode mark.mjs hidden \u001b[2K‮';
  const d = project({
    claims: [claim('c-1', 'pin', 'Version `1.2.3`')],
    config: { pins: { version: sneaky } },
  });
  const out = execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d, '--list-commands'], {
    cwd: pluginDir, encoding: 'utf8', timeout: 20_000,
  });

  expect(out).toContain('node mark.mjs config\\u000d\\u000anode mark.mjs hidden \\u001b[2K\\u202e');
  expect(out).not.toContain('\u001b');
  expect(out).not.toContain('‮');
  expect(ran(d, 'config')).toBe(false);
  expect(ran(d, 'hidden')).toBe(false);
});

// ---------------------------------------------------------------------------
// Pin commands cannot read the environment's token.
// ---------------------------------------------------------------------------

// Writes the NAMES of any token variables it can see, never a value.
const ENV_NAMES =
  "import { writeFileSync } from 'node:fs';\n" +
  "const names = Object.keys(process.env).filter((k) => /^VIBE_RUNBOOK_.*_TOKEN$/i.test(k));\n" +
  "writeFileSync(`${process.argv[2]}.env.json`, JSON.stringify({ names, hasPath: Object.keys(process.env).some((k) => /^path$/i.test(k)), marker: process.env.VRB_TEST_MARKER ?? null }));\n" +
  "console.log('1.2.3');\n";

test('pin commands run with no VIBE_RUNBOOK_*_TOKEN in their environment', () => {
  const d = project({
    claims: [
      claim('c-1', 'pin', 'Revision — run: `node env-names.mjs self`'),
      claim('c-2', 'pin', 'Version `1.2.3`'),
    ],
    config: { pins: { version: 'node env-names.mjs config' } },
  });
  writeFileSync(join(d, 'env-names.mjs'), ENV_NAMES);

  execFileSync('node', [cli, 'walk', '--env', 'stub', '--project', d], {
    cwd: pluginDir, encoding: 'utf8', timeout: 20_000,
    env: {
      ...process.env,
      VIBE_RUNBOOK_STUB_TOKEN: DUMMY_TOKEN,
      // Another environment's token is no more the command's business.
      VIBE_RUNBOOK_PROD_TOKEN: `${DUMMY_TOKEN}-prod`,
      VRB_TEST_MARKER: 'kept',
    },
  });

  for (const name of ['self', 'config']) {
    // The file existing proves the command ran; its contents prove what it saw.
    const seen = JSON.parse(readFileSync(join(d, `${name}.env.json`), 'utf8'));
    expect(seen.names).toEqual([]);
    // Only the token variables are removed. The rest of the environment,
    // PATH included, still reaches the command.
    expect(seen.hasPath).toBe(true);
    expect(seen.marker).toBe('kept');
  }
  const walked = JSON.parse(readFileSync(join(d, '.vibe-runbook', 'state', 'claims.json'), 'utf8'));
  expect(walked.claims.map((c) => c.verdict)).toEqual(['PASS', 'PASS']);
});
