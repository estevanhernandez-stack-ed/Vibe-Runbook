import { extractClaims } from './extract.mjs';
import { classifyShape } from './classify.mjs';
import { parseCost } from './cost.mjs';
import { determineVenue } from './venue.mjs';
import { findStubs } from './stubs.mjs';
import { fenceDelimiter, fenceCloses } from './fence.mjs';

export const SCHEMA_VERSION = '1.0.0';

// The cost in force on each line. A heading's note covers its whole section,
// sub-headings included, until a sub-heading carries a note of its own. A `#`
// line inside a code fence is a shell comment, not a heading: read as one, it
// ended the section and dropped the note above it.
function costByLine(lines) {
  const open = [];
  let fence = null;
  return lines.map((line) => {
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
    } else {
      fence = fenceDelimiter(line);
      const heading = /^ {0,3}(#{1,6})\s/.exec(line);
      if (heading) {
        const level = heading[1].length;
        while (open.length > 0 && open.at(-1).level >= level) open.pop();
        const own = parseCost(line);
        open.push({ level, cost: own.raw === null && open.length > 0 ? open.at(-1).cost : own });
      }
    }
    return open.at(-1)?.cost ?? { raw: null, count: null };
  });
}

export function scanRunbook(markdown, filePath) {
  const lines = markdown.split(/\r?\n/);
  const { claims, coverage } = extractClaims(markdown, filePath);
  const venue = determineVenue(filePath);
  const costs = costByLine(lines);

  const enriched = claims.map((c) => {
    const shape = classifyShape(c.text);
    return {
      ...c,
      shape: shape.shape,
      confidence: shape.confidence,
      classifierRule: shape.rule,
      venue,
      cost: { ...(costs[c.source.line - 1] ?? { raw: null, count: null }) },
      verdict: null,
      evidence: null,
      checkedAt: null,
    };
  });

  return { schemaVersion: SCHEMA_VERSION, runbook: filePath, coverage, claims: enriched, stubs: findStubs(markdown) };
}
