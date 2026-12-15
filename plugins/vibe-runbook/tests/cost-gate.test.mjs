import { scanRunbook } from '../engine/scan.mjs';
import { walkCommands, runWalk } from '../engine/cli.mjs';
import { parseCost, wouldSpend } from '../engine/cost.mjs';
import { assignVerdict } from '../engine/verdict.mjs';
import { renderReport } from '../engine/report.mjs';

// The gate used to need a whole number in the nearest heading. Anything else
// that said it spends ("spends money", "spends six credits", "spends $2") was
// read as unpriced, and an unpriced claim ran. Each case here goes through the
// real scan and the real walk listing, because the hole was in the space
// between the parser and the gate.

const PIN = '**Right:** Version `1` — run: `echo hi`';
const FENCE = '```';
const doc = (body) => `# Runbook\n\n${body.replace('@', PIN)}\n`;
const commandsFor = async (body) => walkCommands(scanRunbook(doc(body), 'RUNBOOK.md'), {});

test.each([
  ['a number', '## S · spends 2 credits\n\n@'],
  ['a number word', '## S · spends one check\n\n@'],
  ['a number word past five', '## S · spends six credits\n\n@'],
  ['no number at all', '## S · spends money\n\n@'],
  ['a currency amount', '## S · spends $2\n\n@'],
  ['a decimal under one', '## S · spends 0.5 credits\n\n@'],
  ['a range from zero', '## S · spends 0 to 2 checks\n\n@'],
  ['a range from zero, hyphenated', '## S · spends 0-2 checks\n\n@'],
  ['the verb last', '## S · one step spends\n\n@'],
  ['a no-spend with a condition', '## S · no spend until the last step\n\n@'],
  ['costs instead of spends', '## S · costs 2 credits\n\n@'],
  ['bold', '## S · **spends money**\n\n@'],
  ['the title, not a note', '## Sweep (spends money)\n\n@'],
  ['the section above a sub-heading', '## S · spends 2 credits\n\n### Check it\n\n@'],
  ['two levels up', '## S · spends money\n\n### A\n\n#### B\n\n@'],
  ['a heading above a fenced shell comment', `## S · spends 2 credits\n\n${FENCE}bash\n# run the sweep\nsweep\n${FENCE}\n\n@`],
  ['one free note and one that spends', '## S · no spend to read · spends one check\n\n@'],
])('a cost stated as %s is never run', async (_, body) => {
  expect(await commandsFor(body)).toEqual([]);
});

test.each([
  ['no spend', '## S · no spend\n\n@'],
  ['bold no spend', '## S · **no spend**\n\n@'],
  ['spends nothing', '## S · spends nothing\n\n@'],
  ['spends 0 credits', '## S · spends 0 credits\n\n@'],
  ['no cost', '## S · no cost\n\n@'],
  ['no note', '## S\n\n@'],
  ['a sibling after a section that spends', '## S · spends 2\n\ntext\n\n## T\n\n@'],
  ['a sub-heading that says no spend', '## S · spends 2 credits\n\n### T · no spend\n\n@'],
  ['a title about spending with a no-spend note', '## Spend dashboard · no spend\n\n@'],
  ['a title about cost with no note', '## What it costs\n\n@'],
])('%s still runs', async (_, body) => {
  expect((await commandsFor(body)).map((c) => c.command)).toEqual(['echo hi']);
});

test('a status assertion under an unpriced cost is never probed', async () => {
  const state = scanRunbook('# R\n\n## S · spends money\n\n**Right:** `/health` answers 200.\n', 'RUNBOOK.md');
  expect(state.claims[0].shape).toBe('status-assertion');
  let probes = 0;
  const config = { urls: { [state.claims[0].id]: 'https://stub.invalid/health' } };
  const walked = await runWalk(state, config, {
    runCommand: () => { throw new Error('ran'); },
    probeUrl: async () => { probes += 1; return 200; },
  });
  expect(probes).toBe(0);
  expect(walked[0].verdict).toBe('SPENDS');
});

// A claims.json written by 0.2.2 carries the old parse. The wording is what
// the gate reads, so a cached "0" taken from "0.5" does not open it.
test('the gate reads the wording, not a cached count', () => {
  expect(wouldSpend({ raw: 'spends 0.5 credits', count: 0 })).toBe(true);
  expect(wouldSpend({ raw: 'spends money', count: null })).toBe(true);
  expect(wouldSpend({ raw: 'no spend', count: 0 })).toBe(false);
  expect(wouldSpend({ raw: null, count: 2 })).toBe(true);
  expect(wouldSpend({ raw: null, count: null })).toBe(false);
  expect(wouldSpend(undefined)).toBe(false);
});

test('a count is given only when it is a plain whole number', () => {
  expect(parseCost('· spends 0.5 credits').count).toBeNull();
  expect(parseCost('· spends 2-3 checks').count).toBeNull();
  expect(parseCost('· spends 1,000 tokens').count).toBeNull();
  expect(parseCost('· spends six credits').count).toBe(6);
  expect(parseCost('· spends nothing').count).toBe(0);
});

test('an unpriced SPENDS is in the report, with the way to clear it', () => {
  const claim = assignVerdict(
    { id: 'c-001', shape: 'pin', venue: 'executable', text: 'Version `1`', cost: { raw: 'spends money', count: null } },
    null,
  );
  expect(claim.verdict).toBe('SPENDS');
  const out = renderReport({
    runbook: 'RUNBOOK.md', env: 'prod', claims: [claim], stubs: [],
    coverage: { extracted: 1, markedBlocks: 1, totalBlocks: 1, confidence: 'high', guidance: null },
  });
  expect(out).toContain('spends money × 1');
  expect(out).toContain('`· no spend`');
});
