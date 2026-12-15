# Vibe Runbook

**Your runbook says "do X and you will see W." Vibe Runbook checks whether that is still true.**

Vibe Runbook is a Claude Code plugin that reads a runbook, sorts every claim in it by shape, and checks the claims a machine can check against an environment you name. It never spends money. A past-tense coverage record, such as "tested 17 rooms," is reported and never failed.

It can also draft the runbook. `/vibe-runbook:author` inspects your app and writes what the repository can prove: a revision pin, the run commands, the deploy and rollback scripts where they exist, and the names of the configuration keys. Everything else comes out as explicit questions. It never overwrites a runbook you wrote.

Every walk reports six verdicts: `PASS`, `FAIL`, `BLOCKED`, `SPENDS`, `HUMAN`, `QUESTION`. A missing credential stops the walk with the exact ask. It does not fall back to your local machine.

## Commands

| Command | What it does |
| --- | --- |
| `/vibe-runbook` | State-aware router. Recommends one next move. Never walks or writes on its own |
| `/vibe-runbook:scan` | Inventory a runbook's claims and classify each one |
| `/vibe-runbook:walk` | Walk a runbook against a named environment. Lists the commands first and runs them only after you say yes |
| `/vibe-runbook:remediate` | Rewrite a stale pin as the command that answers it, or the list it summarized |
| `/vibe-runbook:author` | Inspect an app and write an operations runbook that verifies itself |
| `/vibe-runbook:vitals` | Health of the local vibe-runbook state |
| `/vibe-runbook:evolve-runbook` | Reflect on past runs and propose improvements to the plugin itself |

## What is in this folder

- `commands/`: one entry point per command. Each loads its skill.
- `skills/`: the full instructions for each command, plus a shared guide and the router.
- `engine/`: Node modules (ESM). `cli.mjs` is the entry point for `scan`, `walk`, `remediate` and `author`. The rest do one job each: `extract.mjs` and `classify.mjs` find and sort claims, `preflight.mjs` checks credentials, `verify.mjs` and `verdict.mjs` check claims and assign verdicts, `report.mjs` renders the report, `remediate.mjs` plans rewrites, `backup.mjs` copies a file before a rewrite, `author.mjs`, `compose.mjs` and `emit.mjs` draft a runbook, and `gather/` collects facts from source, git and an `agent-access.json` manifest.
- `schemas/`: JSON schemas for claims and evidence.

## What it stores, and where

- `.vibe-runbook/state/claims.json` in your project: the scan cache.
- `.vibe-runbook/config.json` in your project: your pin commands, urls and base urls, read by the walk.
- A backup copy of each file `/vibe-runbook:remediate --apply` changes, next to that file, named `<file>.vibe-runbook-<timestamp>.bak`.

A walk does two things you should know about. It runs the pin commands the runbook and your config name, through a shell in your project root, after you approve the printed list. It also sends a bearer token from `VIBE_RUNBOOK_<ENV>_TOKEN` to urls on the named environment's own origin only. Other urls are probed without the token. Pin commands run with every `VIBE_RUNBOOK_*_TOKEN` variable removed from their environment.

The plugin data folder (`${CLAUDE_PLUGIN_DATA}`, else `~/.claude/plugins/data/vibe-runbook/`) is resolved and not yet written to.

## Install

```text
/plugin marketplace add estevanhernandez-stack-ed/vibe-plugins
/plugin install vibe-runbook@vibe-plugins
```

Then run `/vibe-runbook` in a project that has a runbook.

## More

- [Repository README](https://github.com/estevanhernandez-stack-ed/Vibe-Runbook#readme): invariants, real-application validation, known limits
- [CHANGELOG](https://github.com/estevanhernandez-stack-ed/Vibe-Runbook/blob/main/CHANGELOG.md): release history
- [Vibe Plugins marketplace](https://github.com/estevanhernandez-stack-ed/vibe-plugins): the rest of the family

Built by [626Labs LLC](https://626labs.dev), Fort Worth, TX. MIT license.
