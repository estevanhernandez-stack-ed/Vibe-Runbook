import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestGatherer } from '../engine/gather/manifest.mjs';

const full = fileURLToPath(new URL('./fixtures/app-full/', import.meta.url));
const bare = fileURLToPath(new URL('./fixtures/app-bare/', import.meta.url));
const find = (ev, kind) => ev.facts.filter((f) => f.kind === kind);

test('reads baseUrls and routes from a vibe-access manifest', () => {
  const ev = manifestGatherer.run({ projectRoot: full });
  expect(find(ev, 'base-url').map((f) => f.value)).toContain('https://demo.example.com');
  expect(find(ev, 'route').map((f) => f.value)).toContain('/api/health');
});

test('a prod-safe GET route becomes a health path candidate', () => {
  const ev = manifestGatherer.run({ projectRoot: full });
  expect(find(ev, 'health-path').map((f) => f.value)).toContain('/api/health');
});

test('a dev-only or mutating affordance never becomes a health path', () => {
  const ev = manifestGatherer.run({ projectRoot: full });
  expect(find(ev, 'health-path').map((f) => f.value)).not.toContain('/api/seed');
});

test('no manifest is a gap, not an error', () => {
  const ev = manifestGatherer.run({ projectRoot: bare });
  expect(ev.facts).toHaveLength(0);
  expect(ev.gaps.join(' ')).toMatch(/agent-access\.json/);
});

// ---------------------------------------------------------------------------
// Review X1-1 (2026-12-01). The reader was tested against a manifest shape
// written by hand for this suite (`name`, `method`, `path` at the top of each
// affordance). vibe-access has never written that: it writes `id` and
// `transport: { type, method, path }`. On a real manifest every route fact
// came back with no key and no value, no health path was ever found, and
// `gaps` was empty, so nothing said the manifest had been unusable.
//
// The fixture below is vibe-access's OWN test fixture, copied byte for byte
// (see fixtures/vibe-access-weseeyou/ORIGIN.txt). The expected counts are
// computed from the file itself rather than typed in, so a refreshed copy
// keeps the test honest.
// ---------------------------------------------------------------------------

const weseeyou = fileURLToPath(new URL('./fixtures/vibe-access-weseeyou/', import.meta.url));
const weseeyouManifest = JSON.parse(readFileSync(join(weseeyou, 'agent-access.json'), 'utf8'));

test('contract: every affordance in vibe-access\'s own manifest-weseeyou.json fixture becomes a keyed route fact', () => {
  const ev = manifestGatherer.run({ projectRoot: weseeyou });
  const routes = find(ev, 'route');

  expect(weseeyouManifest.affordances.length).toBeGreaterThan(0);
  expect(routes).toHaveLength(weseeyouManifest.affordances.length);
  for (const f of routes) {
    expect(typeof f.key).toBe('string');
    expect(f.key.length).toBeGreaterThan(0);
    expect(typeof f.value).toBe('string');
    expect(f.value).toMatch(/^\//);
  }
  expect(routes.map((f) => f.key)).toEqual(weseeyouManifest.affordances.map((a) => a.id));
  expect(routes.map((f) => f.value)).toEqual(weseeyouManifest.affordances.map((a) => a.transport.path));
  expect(ev.gaps).toEqual([]);
});

test('contract: GET plus prod-safe affordances in vibe-access\'s own manifest-weseeyou.json fixture become health-path facts', () => {
  const ev = manifestGatherer.run({ projectRoot: weseeyou });
  const expected = weseeyouManifest.affordances.filter(
    (a) => a.transport.method === 'GET' && a.tier === 'prod-safe'
  );

  expect(expected.length).toBeGreaterThan(0);
  const health = find(ev, 'health-path');
  expect(health.map((f) => f.key)).toEqual(expected.map((a) => a.id));
  expect(health.map((f) => f.value)).toEqual(expected.map((a) => a.transport.path));
});

test('contract: a non-GET or dev-tier affordance in the real fixture never becomes a health path', () => {
  const ev = manifestGatherer.run({ projectRoot: weseeyou });
  const healthKeys = new Set(find(ev, 'health-path').map((f) => f.key));
  const excluded = weseeyouManifest.affordances.filter(
    (a) => a.transport.method !== 'GET' || a.tier !== 'prod-safe'
  );

  expect(excluded.length).toBeGreaterThan(0);
  for (const a of excluded) expect(healthKeys.has(a.id)).toBe(false);
});

function projectWith(manifest) {
  const d = mkdtempSync(join(tmpdir(), 'vrb-manifest-'));
  writeFileSync(join(d, 'agent-access.json'), JSON.stringify(manifest), 'utf8');
  return d;
}

test('a manifest whose affordances cannot be read is a stated gap, never silent empty facts', () => {
  // The shape this suite used to imagine. No writer produces it.
  const d = projectWith({
    baseUrls: { dev: 'http://localhost:5001' },
    affordances: [
      { name: 'health', method: 'GET', path: '/api/health', tier: 'prod-safe' },
      { name: 'seed', method: 'POST', path: '/api/seed', tier: 'dev' },
    ],
  });
  const ev = manifestGatherer.run({ projectRoot: d });

  expect(find(ev, 'route')).toHaveLength(0);
  expect(find(ev, 'health-path')).toHaveLength(0);
  expect(find(ev, 'base-url').map((f) => f.value)).toEqual(['http://localhost:5001']);
  expect(ev.gaps.join(' ')).toMatch(/2 of 2 affordances in agent-access\.json could not be read/);
});

test('an unreadable affordance beside readable ones is counted in a gap and emits no keyless fact', () => {
  const d = projectWith({
    baseUrls: { dev: 'http://localhost:5001' },
    affordances: [
      { id: 'health', tier: 'prod-safe', transport: { type: 'http', method: 'GET', path: '/api/health' } },
      { id: 'broken', tier: 'prod-safe' },
    ],
  });
  const ev = manifestGatherer.run({ projectRoot: d });

  expect(find(ev, 'route')).toEqual([
    { kind: 'route', key: 'health', value: '/api/health', source: 'agent-access.json' },
  ]);
  expect(find(ev, 'health-path').map((f) => f.key)).toEqual(['health']);
  expect(ev.gaps.join(' ')).toMatch(/1 of 2 affordances in agent-access\.json could not be read/);
});
