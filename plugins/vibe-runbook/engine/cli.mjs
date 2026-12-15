#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { join, dirname, basename, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanRunbook } from './scan.mjs';
import { preflight } from './preflight.mjs';
import { verifyPin, verifyStatus, isSelfAnswering } from './verify.mjs';
import { assignVerdict } from './verdict.mjs';
import { wouldSpend } from './cost.mjs';
import { renderReport } from './report.mjs';
import { planRemediation, renderPlan } from './remediate.mjs';
import { backupFile } from './backup.mjs';
import { authorRunbook, authorProbePlan } from './author.mjs';
import { resolveBaseUrl, sameOrigin } from './compose.mjs';
import { manifestGatherer } from './gather/manifest.mjs';

// Bound to the project root, not to wherever the engine happens to be running
// from (Fix 5, 2026-08-14 final review). A pin's verification command is
// written from the project's point of view -- `git rev-parse --short HEAD`
// means the project's HEAD -- and running it in the installed plugin directory
// answers a different question with a straight face.
//
// The environment a pin command runs in has every VIBE_RUNBOOK_*_TOKEN
// variable removed (review X4-1, 2026-12-01). Preflight refuses to walk
// without the named environment's token, so that variable was always set
// when a pin command ran, and a command written in a runbook could read it.
// A pin command answers "what revision is this"; it has no use for a
// credential that exists to authenticate the walk's own probes. Every
// environment's token is removed, not only the named one, and nothing else
// is touched: PATH and the rest of the environment still reach the command.
const TOKEN_VAR_RE = /^VIBE_RUNBOOK_.*_TOKEN$/i;
const withoutTokens = (env) =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !TOKEN_VAR_RE.test(name)));
const shellIn = (cwd) => (cmd) => execSync(cmd, { encoding: 'utf8', cwd, env: withoutTokens(process.env) });

const tokenVar = (env) => `VIBE_RUNBOOK_${env.toUpperCase()}_TOKEN`;
const tokenFor = (env) => process.env[tokenVar(env)];

// Never prints the credential, only whether one is present and what to ask
// for. The token itself is read separately, by the walk, and handed straight
// to the probe -- it must not travel inside a result object that anything
// downstream renders.
const credentialFor = (env) => {
  const token = tokenFor(env);
  return token
    ? { present: true }
    : { present: false, ask: `set ${tokenVar(env)} for environment "${env}"` };
};

// Node's own fetch, not a shell-out (Fix 1, 2026-08-14 re-review #2). The
// earlier binding shelled to `curl -s -o /dev/null -w "%{http_code}" <url>`,
// which was broken on Windows two ways, both confirmed directly rather than
// assumed: against an unreachable target it exited nonzero regardless of
// reachability, because /dev/null is not a real path under cmd.exe (curl
// error 23, write error); against a REAL reachable local server it hung
// outright under execSync -- timed out rather than erroring -- which is
// worse than a wrong verdict. fetch removes the shell, the null-sink
// assumption, and the platform difference in one move. A 10s AbortSignal
// keeps a dead or slow endpoint from ever hanging a walk the way the old
// binding just did.
//
// The credential is now carried, not just counted (Fix 8, 2026-08-14 final
// review). preflight hard-stops a walk that has no VIBE_RUNBOOK_<ENV>_TOKEN,
// and this function used to check that same variable was present and then
// probe without it -- a turnstile opening onto an unauthenticated request. A
// runbook claim like "the dashboard returns 200" got 401 back and produced a
// FAIL against a runbook that was telling the truth, which is the same
// false-FAIL class the walk protocol's "contract source beats the guess" rule
// exists to prevent. It is a factory rather than a bare function so the header
// construction is testable with an injected fetch and no network at all; the
// real binding takes `fetch` by default. The token authenticates the request
// and appears nowhere else -- not in evidence, not in the persisted claim, not
// in the report (guide invariant 5).
//
// `carriesToken` decides, per url, whether the header goes out at all (review
// X4-4, 2026-12-01). The header used to be built once and attached to every
// url the probe was handed. The default keeps that for `author`, whose urls
// compose.mjs has already bound to the named environment's origin; the walk
// passes a real check (walkProbe below), because its urls come from a config
// file that names no environment.
export function makeProbe(token, fetchImpl = fetch, carriesToken = () => true) {
  return async function probe(url) {
    const headers = token && carriesToken(url) ? { Authorization: `Bearer ${token}` } : {};
    try {
      // A 10s AbortSignal keeps a dead or slow endpoint from hanging a walk.
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10_000) });
      return res.status;
    } catch (e) {
      // Node reports every transport failure as the bare string "fetch
      // failed" and hides the reason on e.cause. That message is what a
      // BLOCKED verdict renders, in a report and now on the page of a
      // generated runbook -- "could not be verified: probe failed: fetch
      // failed" names no reason at all, which is a visible note that tells
      // the reader nothing (found while re-running :author after the
      // 2026-08-14 whole-branch review, on a deliberately-unreachable
      // host). The cause is a system error -- ECONNREFUSED, ENOTFOUND, a
      // timeout -- never a credential.
      const cause = e?.cause?.message ?? e?.cause?.code;
      throw cause ? new Error(`${e.message}: ${cause}`) : e;
    }
  };
}

// The walk's probe, and the only place the walk's token is bound to a url
// (review X4-4, 2026-12-01). `config.urls` is keyed by claim id with no
// environment in the key, so `walk --env prod` used to send
// VIBE_RUNBOOK_PROD_TOKEN to every url in that file: one `:author --env local`
// had recorded as http://127.0.0.1:3000/..., or one that arrived with a
// cloned repo. `author` was closed against exactly this on 2026-08-14
// (compose.mjs: the env NAMES the base url, and a url must be same-origin
// with it). This is the same rule, with the same two functions, on the walk:
//
//   - The token goes only to a url whose origin is the origin of the base
//     url the manifest gives for the named environment (baseUrls.<env> in
//     agent-access.json, read the way compose.mjs reads it).
//   - Any other url is still probed, without the token, and the claim's
//     evidence says the token was withheld. A probe that had no credential
//     is not the same evidence as one that did, and the reader has to be
//     able to tell them apart.
//   - When the manifest names no base url for the environment (no manifest,
//     no entry, or a manifest that cannot be read), `baseUrls.<env>` in
//     .vibe-runbook/config.json is used instead (the builder's ruling,
//     2026-12-02). Without it a project that has no manifest, or an
//     environment vibe-access's schema has no slot for (it allows `dev` and
//     `prod` only), could never authenticate a walk. The manifest wins when
//     both name one: config.json fills a gap, it does not override.
//   - Neither names one: the token is sent nowhere. There is no fallback to
//     another environment's base url.
//
// Both files can arrive with a cloned repo, so where the token would go is
// printed by the listing the walk skill shows before a walk
// (tokenDestination below), and a base url taken from config.json is named
// above the walk's report.
//
// The header decision and the note come from one closure on purpose, so the
// report cannot say "withheld" about a url the token was sent to, or stay
// silent about one it was kept from.
export function walkProbe({ root, env, token, config = {}, fetchImpl = fetch }) {
  let baseUrl = '';
  let baseUrlSource = null;
  try {
    baseUrl = resolveBaseUrl(manifestGatherer.run({ projectRoot: root }).facts, env);
  } catch {
    // An unreadable manifest names no base url. The config may still.
  }
  if (baseUrl) {
    baseUrlSource = `baseUrls.${env} in agent-access.json`;
  } else {
    // Own key only, a string, http or https, and parseable: anything else
    // names no origin, and a base url that names no origin sends the token
    // nowhere.
    const table = config?.baseUrls;
    const named = table && typeof table === 'object' && Object.hasOwn(table, env) ? table[env] : null;
    if (typeof named === 'string' && /^https?:/.test(named) && sameOrigin(named, named)) {
      baseUrl = named;
      baseUrlSource = `baseUrls.${env} in .vibe-runbook/config.json`;
    }
  }
  const carriesToken = (url) => sameOrigin(url, baseUrl);
  const tokenNote = (url) => {
    if (carriesToken(url)) return null;
    return baseUrl
      ? `token withheld: not on the "${env}" environment's origin`
      : `token withheld: no base url is configured for "${env}"`;
  };
  return { baseUrl, baseUrlSource, probeUrl: makeProbe(token, fetchImpl, carriesToken), tokenNote };
}

// Where a walk would send the environment's token, as one line for the
// listing the walk skill shows before a walk. The decision is walkProbe's
// own, so the line cannot say one origin while the walk uses another.
export function tokenDestination(env, { baseUrl, baseUrlSource }) {
  if (!env) return null;
  return baseUrl
    ? `The "${shown(env)}" token would be sent only to urls on ${shown(new URL(baseUrl).origin)} (${shown(baseUrlSource)}).`
    : `No base url is configured for "${shown(env)}", so the token would be sent nowhere.`;
}

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

// The one root every path in this file hangs off (Fix 5, 2026-08-14 final
// review). Config and state used to be joined off process.cwd(), while the
// family convention runs the engine FROM the plugin directory -- so a walk
// invoked the documented way wrote .vibe-runbook/ into the installed plugin
// and read config from there too. vibe-access solves this with
// `resolve(flags.app ?? process.cwd())`; same move, named for what this plugin
// operates on.
const projectRoot = () => resolvePath(arg('project') ?? process.cwd());

const statePath = (root) => join(root, '.vibe-runbook', 'state', 'claims.json');

// Local house style, not the environment's. Absent config is normal -- most
// runbooks are walked without one, and this is the only place that has to
// know the difference between "no file" and "malformed file" (Fix 2,
// 2026-08-14 review: nothing previously read this file at all, so
// verifyPin's config.pins fallback was unreachable dead code).
function loadConfig(root) {
  const configPath = join(root, '.vibe-runbook', 'config.json');
  if (!existsSync(configPath)) return {};
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

// Pins key their config entry by label (verify.mjs's resolveCommand does the
// same split on the claim text). A status assertion is usually a full
// sentence with no such label -- "Every new route answers 401" has nothing
// to split on -- so this keys by claim id instead, which is stable across a
// scan-then-walk because ids are assigned once, at scan time (Fix 3,
// 2026-08-14 review).
function resolveUrl(claim, config) {
  if (claim.url) return claim.url;
  return config.urls?.[claim.id] ?? null;
}

// The walk orchestration, parameterized by every side-effecting dependency
// -- a command runner and a url prober -- exactly the way verifyPin and
// verifyStatus already take theirs. This is the seam the suite actually
// tests (2026-08-14 re-review #3): inject a stub `probeUrl`, assert that
// what it returns drives the verdict, no network and no shell involved. The
// CLI entry point below is the only caller that passes the real bindings
// (shell, makeProbe(token)).
//
// `tokenNote` (review X4-4, 2026-12-01) answers, for a url, whether the
// environment's token was withheld from its probe and why, or null when it
// was not. It leads the evidence rather than trailing it because report.mjs
// caps an evidence line at a fixed width and a long url would push a trailing
// note off the end.
export async function runWalk(state, config, { runCommand, probeUrl, tokenNote = () => null }) {
  // verifyStatus calls its httpProbe argument synchronously and expects a
  // return value back, not a Promise -- that contract in verify.mjs does
  // not change. probeUrl is inherently async (fetch, or a stub standing in
  // for it), so every reachable url is probed up front, here, before the
  // synchronous pass below. The function actually handed to verifyStatus
  // is a plain synchronous lookup into what was already probed -- a
  // cost-flagged or unresolvable url is never in this map, so it is never
  // probed either.
  const probeResults = new Map();
  for (const c of state.claims) {
    if (c.shape !== 'status-assertion') continue;
    if (wouldSpend(c.cost)) continue; // never probes a claim that spends
    const url = resolveUrl(c, config);
    if (!url || probeResults.has(url)) continue;
    try {
      probeResults.set(url, { status: await probeUrl(url) });
    } catch (e) {
      probeResults.set(url, { error: e });
    }
  }
  const probe = (url) => {
    const r = probeResults.get(url);
    if (r?.error) throw r.error;
    return r?.status;
  };

  return state.claims.map((c) => {
    // Gate BEFORE the call, not after. `assignVerdict(c, verifyPin(...))`
    // evaluates `verifyPin(...)` as a normal JS argument before
    // `assignVerdict` is ever entered, so assignVerdict's own cost check
    // (verdict.mjs) always ran too late to stop the spend it exists to
    // stop (Fix 1, 2026-08-14 review, caught live with a sentinel file). A
    // cost-flagged claim must never reach a verifier at all.
    if (wouldSpend(c.cost)) return assignVerdict(c, null);
    if (c.shape === 'pin') return assignVerdict(c, verifyPin(c, { runCommand, config }));
    if (c.shape === 'status-assertion') {
      // The resolved url is derived from config for THIS walk only -- it
      // is never written back onto the persisted claim (2026-08-14
      // re-review #4). Doing so used to mean a corrected config.urls entry
      // was silently ignored on the next walk, because claim.url would
      // already be truthy from the previous run and resolveUrl prefers it.
      // claims.json should carry what scan found plus the last walk's
      // verdicts, not a cached copy of configuration that can change
      // underneath it. verifyStatus still needs the url to probe and to
      // name in its evidence, so it goes into the object built just for
      // that call; assignVerdict gets the original, unmodified claim.
      const url = resolveUrl(c, config);
      const checkResult = verifyStatus({ ...c, url }, { httpProbe: probe });
      const note = url ? tokenNote(url) : null;
      if (note) {
        const field = checkResult.blocked ? 'blocked' : 'evidence';
        checkResult[field] = `[${note}] ${checkResult[field]}`;
      }
      return assignVerdict(c, checkResult);
    }
    return assignVerdict(c, null);
  });
}

// What a walk would execute, without executing it (review X4-1, 2026-12-01).
// A walk runs commands through a shell in the project root: a pin that
// carries a `run:` span, a pin whose command sits in config.pins, a command
// cached on the claim. Those come from files the person walking may not have
// written, and nothing used to show them before they ran.
//
// The list is not a second reading of the rules. It is runWalk itself, one
// claim at a time, handed a runner that records the command instead of
// running it and a probe that never leaves the process. So the cost gate,
// the shape gate and the order verifyPin resolves a command in are the real
// ones, and the list cannot drift from what the walk does: a command the
// walk would reach is on it, and a command the walk would skip (a claim
// that spends, a pin with no readable value) is not.
export async function walkCommands(state, config) {
  const listed = [];
  for (const c of state.claims ?? []) {
    const reached = [];
    await runWalk({ claims: [c] }, config, {
      runCommand: (cmd) => { reached.push(cmd); return ''; },
      probeUrl: async () => undefined,
    });
    // Where the command came from, in the order verifyPin prefers them.
    const origin = c.command
      ? 'cached on the claim in .vibe-runbook/state/claims.json'
      : isSelfAnswering(c)
        ? 'the `run:` span in the runbook'
        : 'config.pins in .vibe-runbook/config.json';
    for (const command of reached) listed.push({ id: c.id, source: c.source, origin, command });
  }
  return listed;
}

// A command is shown exactly as written, with one exception: a character
// that would change what a terminal displays (a carriage return, an escape
// sequence, a bidirectional override) is spelled out as its code point, so
// the line a person approves cannot be overwritten by the command on it.
const UNPRINTABLE_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const shown = (command) =>
  String(command).replace(UNPRINTABLE_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);

export function renderCommandList(listed, root, tokenLine = null) {
  const out = [];
  if (listed.length === 0) {
    out.push('This walk would run no commands.', '');
  } else {
    out.push(
      `This walk would run ${listed.length} command${listed.length === 1 ? '' : 's, each'} through a shell in ${root}, with your rights:`,
      '',
    );
    listed.forEach((l, i) => {
      const file = l.source?.file ? String(l.source.file).split(/[\\/]/).pop() : null;
      const where = file && l.source?.line ? ` at ${file}:${l.source.line}` : '';
      out.push(`${i + 1}. claim ${l.id}${where}, from ${l.origin}`, `     ${shown(l.command)}`, '');
    });
  }
  if (tokenLine) out.push(tokenLine, '');
  out.push('Nothing was run and nothing was probed.');
  return out.join('\n');
}

// What `author --env` would request, as the author skill shows it before
// the run (review X1-1b, 2026-12-02). Same posture as renderCommandList
// above: every address verbatim and numbered, the count in the first line,
// and what was left out named with its reason. A url comes from a manifest
// the user may not have written alone, so it goes through `shown` like a
// command does.
const SKIP_REASONS = [
  ['pattern', 'a wildcard or a parameter in the path, and a request to the pattern itself proves nothing'],
  ['other-origin', 'a full url on another origin than the named environment'],
  ['no-base-url', 'no base url to join the path to'],
];

export function renderProbeList(plan) {
  const out = [];
  const { env, baseUrl, urls, skipped } = plan;
  if (!env) {
    out.push('No --env named, so this run would send no requests. The health section is left as a question.', '');
  } else if (urls.length === 0) {
    out.push(
      baseUrl
        ? `This run would send no requests: nothing in the manifest is a checkable read on the "${shown(env)}" environment.`
        : `This run would send no requests: no base url is configured for environment "${shown(env)}" ` +
          `(agent-access.json has no baseUrls.${shown(env)}).`,
      '',
    );
  } else {
    out.push(
      `This run would send ${urls.length} GET request${urls.length === 1 ? '' : 's'} to the "${shown(env)}" environment ` +
      `(${shown(baseUrl)}), each carrying the ${tokenVar(env)} token as a bearer header:`,
      '',
    );
    urls.forEach((u, i) => out.push(`${i + 1}. ${shown(u)}`));
    out.push(
      '',
      'Each becomes a line under "Is it up" in the runbook saying the path answers 200, ' +
      'with a visible note beside it when it did not.',
      '',
    );
  }
  for (const [reason, why] of SKIP_REASONS) {
    const left = skipped.filter((s) => s.reason === reason);
    if (left.length === 0) continue;
    out.push(`Not requested, ${left.length} with ${why}:`);
    for (const s of left) out.push(`  - ${shown(s.path)}`);
    out.push('');
  }
  out.push('Nothing was requested and nothing was written.');
  return out.join('\n');
}

// Guards the CLI dispatch below so importing this file (as tests import
// runWalk) never runs it -- only executing it directly, as the entry
// point, does. Paths are resolved through path.resolve rather than
// compared as raw strings because process.argv[1] and import.meta.url
// disagree on separators and URL-encoding on Windows.
const isMain =
  process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url));

if (isMain) {
  const command = process.argv[2];
  const root = projectRoot();

  if (command === 'scan') {
    const runbook = arg('runbook');
    if (!runbook) { console.error('scan needs --runbook <path>'); process.exit(1); }
    // Relative means relative to the project, not to wherever the engine was
    // launched. Absolute paths pass through untouched.
    const runbookPath = resolvePath(root, runbook);
    const out = scanRunbook(readFileSync(runbookPath, 'utf8'), runbookPath);
    const dest = statePath(root);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
    console.log(`scanned ${out.claims.length} claims, confidence ${out.coverage.confidence}`);
  } else if (command === 'walk' && process.argv.includes('--list-commands')) {
    // Internal to the walk skill, which runs this first and shows the result
    // to the user before any walk (review X4-1, 2026-12-01). Deliberately
    // absent from the usage line: it is the listing step of a walk, not a
    // command of its own. It needs no credential and takes none: nothing is
    // probed, nothing is run, and the claims cache is not rewritten.
    let state;
    try {
      state = JSON.parse(readFileSync(statePath(root), 'utf8'));
    } catch {
      console.error('no cached scan; run `vibe-runbook scan --runbook <path> --project <path>` first');
      process.exit(1);
    }
    const listConfig = loadConfig(root);
    const listEnv = arg('env');
    console.log(renderCommandList(
      await walkCommands(state, listConfig),
      root,
      tokenDestination(listEnv, walkProbe({ root, env: listEnv, token: undefined, config: listConfig })),
    ));
  } else if (command === 'walk') {
    const env = arg('env');
    if (!env) { console.error('walk needs --env <name>; there is no default environment'); process.exit(1); }

    const dest = statePath(root);
    let state;
    try {
      state = JSON.parse(readFileSync(dest, 'utf8'));
    } catch {
      console.error('no cached scan; run `vibe-runbook scan --runbook <path> --project <path>` first');
      process.exit(1);
    }

    const pre = preflight({ env, credentialCheck: () => credentialFor(env) });
    if (!pre.ok) {
      console.error(`BLOCKED: ${pre.blocked}`);
      console.error(`ask: ${pre.ask}`);
      process.exit(1);
    }

    const config = loadConfig(root);
    // The token is bound to the named environment's own origin before any
    // probe goes out (review X4-4, 2026-12-01; see walkProbe).
    const { baseUrl, baseUrlSource, probeUrl, tokenNote } = walkProbe({ root, env, token: tokenFor(env), config });
    if (!baseUrl) {
      console.log(
        `no base url is configured for environment "${env}" (neither agent-access.json nor ` +
        `.vibe-runbook/config.json has baseUrls.${env}), ` +
        'so the token was sent nowhere: every probe below went out without it.\n'
      );
    } else if (baseUrlSource.endsWith('.vibe-runbook/config.json')) {
      // Named out loud because this file is the fallback, and it is the one
      // a hand edit or a pull request is most likely to have touched.
      console.log(
        `the "${env}" token went only to urls on ${new URL(baseUrl).origin}: ${baseUrlSource}, ` +
        `because agent-access.json names no base url for "${env}".\n`
      );
    }
    const walked = await runWalk(state, config, { runCommand: shellIn(root), probeUrl, tokenNote });

    writeFileSync(dest, `${JSON.stringify({ ...state, env, claims: walked }, null, 2)}\n`, 'utf8');
    // Review Fix 5 (coordinator round): scan.mjs caches `stubs` on every
    // scan, and renderReport already knows how to render them ("N sections
    // unwritten") -- but nothing here ever forwarded state.stubs into the
    // call, so the param silently defaulted to [] and the line never
    // appeared in real walk output, no matter how incomplete the runbook.
    console.log(renderReport({
      runbook: state.runbook, env, claims: walked, coverage: state.coverage, stubs: state.stubs,
    }));
  } else if (command === 'remediate') {
    // The only mutating path in the plugin, and the posture is the point: the
    // default prints diffs and does nothing at all. `--apply` is the whole
    // difference between reading and writing, which is why it has to be typed
    // (Fix 4, 2026-08-14 final review -- this command was advertised in the
    // command surface, in its SKILL, and twice in every walk report, with no
    // entry point anywhere; an agent asked for it would hand-roll the rewrite
    // and bypass the tested, backed-up implementation entirely).
    const apply = process.argv.includes('--apply');

    let state;
    try {
      state = JSON.parse(readFileSync(statePath(root), 'utf8'));
    } catch {
      console.error('no cached scan; run `vibe-runbook scan --runbook <path> --project <path>` first');
      process.exit(1);
    }

    const plan = planRemediation(state.claims ?? [], loadConfig(root));

    if (!apply) {
      console.log(renderPlan(plan, { applied: false }));
    } else {
      // One backup per file, taken before that file's first write, and the
      // write itself is a verbatim match on the claim's own text. A claim
      // whose text does not appear verbatim is reported and skipped: writing a
      // guess into somebody's runbook is the one thing this path must never
      // do. Two causes, and the message names both rather than asserting one.
      // The document may have moved under the cached scan. Or the claim was
      // joined across a line wrap at extraction -- STAR's own HEAD pin is
      // exactly that, "HEAD" ending line 4 and "`0855bd2`" opening line 5
      // under a `> ` prefix -- so the joined text is correct as a claim and
      // has no verbatim span in the file. Rewriting a wrapped claim means
      // rewriting the wrap, which is a v0.2 problem and not one to guess at.
      const backups = new Map();
      const unmatched = [];
      for (const p of plan.proposals) {
        const file = p.source?.file;
        if (!file || !existsSync(file)) { unmatched.push(p); continue; }
        const current = readFileSync(file, 'utf8');
        if (!current.includes(p.before)) { unmatched.push(p); continue; }
        if (!backups.has(file)) backups.set(file, backupFile(file));
        // The replacer-function form, not a plain string: `p.after` is built
        // from user-supplied config (config.pins.<label>), and
        // String.prototype.replace treats `$&`, `` $` ``, `$'`, `$$` inside a
        // *string* replacement as substitution patterns -- an ordinary
        // ANSI-C-quoted bash command (`echo $'9.9.9'`) would splice the rest
        // of the document into the write. A function return is never
        // pattern-interpreted.
        writeFileSync(file, current.replace(p.before, () => p.after), 'utf8');
      }
      console.log(renderPlan(
        { proposals: plan.proposals.filter((p) => !unmatched.includes(p)), needsContext: plan.needsContext },
        { applied: true, backups: [...backups.values()] },
      ));
      for (const p of unmatched) {
        console.error(
          `skipped ${p.id}: no verbatim match in ${p.source?.file ?? 'any file'}. ` +
          'Either the document moved under the cached scan (re-run :scan), or the claim was ' +
          'joined across a line wrap and has no single-line span to replace. Nothing was written for it.'
        );
      }
    }
  } else if (command === 'author' && process.argv.includes('--list-probes')) {
    // Internal to the author skill, which runs this first and shows the
    // result to the user before any `--env` run (review X1-1b, 2026-12-02).
    // Deliberately absent from the usage line, like `walk --list-commands`:
    // it is the listing step of an author run, not a command of its own. It
    // needs no credential and takes none: nothing is requested, no command
    // is run, and no runbook, proposal or config is written.
    console.log(renderProbeList(authorProbePlan({ projectRoot: root, env: arg('env') })));
  } else if (command === 'author') {
    // The other mutating path, and it never touches an existing runbook --
    // see author.mjs's own "never clobbers" comment. A generated document is
    // a proposal until a person merges it in, same posture as remediate's
    // diff-by-default above.
    let appName = basename(root);
    try {
      appName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name || appName;
    } catch {
      // no package.json, or unparseable — the directory name is a fine fallback
    }

    // Review Fix 3 (coordinator round): every other path in this file
    // resolves against --project (see the comment at the top on
    // projectRoot) -- `--out` was the one exception, passed through raw.
    // `--project <target> --out docs/RUNBOOK.md` run from a different cwd
    // therefore wrote nothing into the intended project and instead dropped
    // a proposal beside an unrelated file under the operator's own cwd.
    // Resolved the same way `scan` resolves `--runbook`: relative means
    // relative to the project, absolute passes through untouched.
    const outArg = arg('out');

    // Fix 1 (2026-08-14 whole-branch review), reproduced with live
    // listeners before it was fixed: this branch never called preflight --
    // the walk branch was the only caller -- so `:author` with two base
    // urls and no `--env` and no token probed PROD, unauthenticated, and
    // wrote "answers 200" down as a PASS. And because the token was chosen
    // from `--env` while the url was chosen as the first https base-url in
    // FILE ORDER, `--env prod` against a manifest listing `local` first
    // sent a production bearer token to http://127.0.0.1 in the clear.
    //
    // `--env` is now required before anything is probed, and it names the
    // base url rather than merely selecting a token (see compose.mjs).
    // Omitted, nothing is probed at all and the health section emits its
    // stub question, which is the honest outcome and already what every
    // project without a manifest gets. Named, the credential turnstile is
    // the walk's, unchanged: guide invariant 2, hard stop with the exact
    // ask, never a fallback to somewhere greener.
    const env = arg('env');
    if (env) {
      const pre = preflight({ env, credentialCheck: () => credentialFor(env) });
      if (!pre.ok) {
        console.error(`BLOCKED: ${pre.blocked}`);
        console.error(`ask: ${pre.ask}`);
        process.exit(1);
      }
    }

    // Review Fix 2 (coordinator round): authorRunbook is now async -- it has
    // to pre-fetch every status-assertion url itself before verifying,
    // because makeProbe's real binding is an async fetch and verifyStatus's
    // contract is synchronous. Awaited here the same way `walk` above
    // already awaits runWalk.
    const result = await authorRunbook({
      projectRoot: root,
      appName,
      env,
      out: outArg ? resolvePath(root, outArg) : undefined,
      runCommand: shellIn(root),
      probeUrl: makeProbe(env ? tokenFor(env) : undefined),
    });

    console.log(`gathered from: ${result.evidence.ran.join(', ') || 'nothing'}`);
    if (result.evidence.skipped.length > 0) {
      console.log(`skipped: ${result.evidence.skipped.join(', ')}`);
    }
    if (!env) {
      console.log('no --env named, so nothing was probed; the health section is left as a question.');
    }
    const stubCount = result.sections.reduce((n, s) => n + s.stubs.length, 0);
    if (result.wrote) {
      console.log(`wrote ${result.outPath}`);
    } else {
      console.log(`a runbook already exists and was NOT overwritten.`);
      console.log(`proposal written to ${result.outPath} — read the diff and merge what you want.`);
    }
    if (result.configPath) {
      console.log(`recorded the url it checked in ${result.configPath}, so the next walk checks the same one.`);
    }
    console.log(`${stubCount} sections are unwritten and need you.`);
  } else {
    console.error(
      'usage: vibe-runbook <scan|walk|remediate|author> [--runbook <path>] [--env <name>] ' +
      '[--project <path>] [--apply] [--out <path>]\n' +
      'author: --env is optional and gates every live probe; without it the health section is a question.'
    );
    process.exit(1);
  }
}
