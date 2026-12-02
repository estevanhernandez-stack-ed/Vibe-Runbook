import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeEvidence } from './contract.mjs';

const CANDIDATES = ['agent-access.json', '.vibe-access/agent-access.json'];

export const manifestGatherer = {
  name: 'manifest',
  run({ projectRoot }) {
    const facts = [];
    const gaps = [];

    const found = CANDIDATES.map((c) => join(projectRoot, c)).find((p) => existsSync(p));
    if (!found) {
      gaps.push('no agent-access.json, so routes and base urls were derived from source instead');
      return makeEvidence('manifest', { facts, gaps });
    }

    let m;
    try {
      m = JSON.parse(readFileSync(found, 'utf8'));
    } catch (e) {
      gaps.push(`agent-access.json could not be parsed: ${e.message}`);
      return makeEvidence('manifest', { facts, gaps });
    }

    for (const [env, url] of Object.entries(m.baseUrls ?? {})) {
      facts.push({ kind: 'base-url', key: env, value: url, source: 'agent-access.json' });
    }

    // The shape vibe-access writes (its engine/map.mjs and
    // schemas/manifest.schema.json): the key is `id`, and method and path
    // live under `transport`. This used to read `a.name`, `a.method` and
    // `a.path`, a shape nothing has ever written, so on a real manifest every
    // route fact came back with no key and no value, no health path was ever
    // found, and nothing said so (review X1-1, 2026-12-01). An affordance
    // that cannot be read emits no fact and is counted in a gap instead.
    const affordances = m.affordances ?? [];
    let unreadable = 0;
    for (const a of affordances) {
      const id = a?.id;
      const method = a?.transport?.method;
      const path = a?.transport?.path;
      if (typeof id !== 'string' || !id || typeof path !== 'string' || !path) {
        unreadable += 1;
        continue;
      }
      facts.push({ kind: 'route', key: id, value: path, source: 'agent-access.json' });
      // Only a prod-safe read is a health candidate. A mutating or dev-only
      // affordance must never be proposed as something to poll.
      if (method === 'GET' && a.tier === 'prod-safe') {
        facts.push({ kind: 'health-path', key: id, value: path, source: 'agent-access.json' });
      }
    }
    if (unreadable > 0) {
      gaps.push(
        `${unreadable} of ${affordances.length} affordances in agent-access.json could not be read ` +
        '(each needs an `id` and a `transport` with `method` and `path`, the shape vibe-access writes), ' +
        'so no routes or health checks were drafted from them'
      );
    }

    return makeEvidence('manifest', { facts, gaps });
  },
};
