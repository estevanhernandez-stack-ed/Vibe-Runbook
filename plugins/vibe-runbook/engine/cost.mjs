// What a heading says a section costs, and whether that closes the gate.
//
// The two are separate on purpose. `count` is for the report and is allowed
// to be unknown. The gate is not: it used to ask for a count above zero, so
// "spends money", "spends six credits" and "spends $2" all came back unknown
// and ran. Now a heading that mentions spending closes the gate unless it
// plainly says there is none. A wrong SPENDS costs one line in a heading; a
// wrong run costs whatever the command bills.
const NUMBERS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

// A note is a `·`-separated part of the heading. The title before the first
// `·` is held to the narrower word, because "What it costs" names a topic and
// "Sweep (spends money)" does not.
const NOTE_RE = /\b(?:spen[dt]|costs?\b)/i;
const TITLE_RE = /\bspen[dt]/i;

const FREE_RE = /^(?:no (?:spend|spending|costs?)|(?:spends?|costs?) (?:nothing|zero|0)(?: [a-z]+)?)$/i;
// Nothing numeric may follow the number: "0.5", "2-3" and "1,000" are not
// the whole number their first digit looks like.
const COUNT_RE = new RegExp(`\\b(?:spends?|costs?) (\\d+|${NUMBERS.join('|')})(?= |$)(?! (?:to|or)\\b)`, 'i');

const plain = (text) => String(text).replace(/[*_`]/g, '').replace(/\s+/g, ' ').trim();
const isFree = (raw) => FREE_RE.test(plain(raw));

function countOf(raw) {
  if (isFree(raw)) return 0;
  const m = plain(raw).match(COUNT_RE);
  if (!m) return null;
  const word = NUMBERS.indexOf(m[1].toLowerCase());
  const n = word === -1 ? Number.parseInt(m[1], 10) : word;
  return n > 0 ? n : null;
}

export function parseCost(heading) {
  const [title, ...notes] = String(heading).split('·').map((s) => s.trim());
  const stated = notes.filter((s) => NOTE_RE.test(s));
  const raw = stated.find((s) => !isFree(s))
    ?? stated[0]
    ?? (TITLE_RE.test(title) ? title.replace(/^#{1,6}\s+/, '') : null);
  return raw === null ? { raw: null, count: null } : { raw, count: countOf(raw) };
}

// The gate. It reads the wording rather than the count, so a claims.json
// cached by an older version is held to the same rule.
export function wouldSpend(cost) {
  if (cost?.raw != null) return !isFree(cost.raw);
  return (cost?.count ?? 0) > 0;
}
