// Look for an event's start (and end) time on its own event page.
//
// Used by scripts/update-tbd-times.js for events whose listing showed only a
// date. Only clear signals count, so a wrong time is never filled in:
//   1. JSON-LD Event data with a start time on the same date
//   2. A "Time:" or "When:" line with a clock time
//   3. One single time range on the page, such as "5:30 to 7:30 PM"
// Anything else returns null and the event stays "Time TBD".
import { pacificWallClock, instantToPacific, parseTimeRange } from '../hub-scrapers.js';

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const AMPM = '(?:a\\.?m\\.?|p\\.?m\\.?)';
const CLOCK = `\\d{1,2}(?::\\d{2})?\\s*${AMPM}?`;
const RANGE_RE = new RegExp(`\\b(${CLOCK})\\s*(?:-|–|—|to|until)\\s*(\\d{1,2}(?::\\d{2})?\\s*${AMPM})(?![a-z])`, 'gi');
const LABEL_RE = new RegExp(`^\\s*(?:time|times|when)\\s*:?\\s*(.*\\d{1,2}(?::\\d{2})?\\s*${AMPM}.*)$`, 'im');

/** "2027-01-28T17:30:00" or with an offset -> Pacific ISO, or null if no time */
function jsonLdStart(value, ymd) {
  const v = String(value || '').trim();
  const m = v.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return null;
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/.test(v);
  const iso = hasOffset ? instantToPacific(new Date(v)) : pacificWallClock(+m[1], +m[2], +m[3], +m[4], +m[5]);
  if (!iso || !iso.startsWith(ymd) || iso.includes('T00:00:00')) return null;
  return iso;
}

function fromJsonLd(blocks, ymd) {
  for (const raw of blocks) {
    let data;
    try { data = JSON.parse(raw); } catch { continue; }
    const items = [].concat(data).flatMap(d => [].concat(d && d['@graph'] ? d['@graph'] : d));
    for (const ld of items) {
      if (!ld || !/Event/.test([].concat(ld['@type']).join(' ')) || !ld.startDate) continue;
      const start = jsonLdStart(ld.startDate, ymd);
      if (!start) continue;
      const end = jsonLdStart(ld.endDate, ymd);
      return { start, end, how: 'event data on the page' };
    }
  }
  return null;
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

/** "January 28", "Jan 28", "Jan. 28th" or "1/28" */
function mentionsDate(text, mo, d) {
  const name = MONTHS[mo - 1];
  const words = new RegExp(`\\b(${name}|${name.slice(0, 3)}\\.?)\\s+0?${d}(st|nd|rd|th)?\\b`, 'i');
  const numeric = new RegExp(`\\b0?${mo}/0?${d}\\b`);
  return words.test(text) || numeric.test(text);
}

function fromText(text, ymd) {
  const [, y, mo, d] = ymd.match(DAY_RE).map(Number);
  const toIso = times => ({
    start: pacificWallClock(y, mo, d, times.start.h, times.start.min),
    end: times.end ? pacificWallClock(y, mo, d, times.end.h, times.end.min) : null,
  });

  // Text clues only count on a page that names the event's date
  if (!mentionsDate(text, mo, d)) return null;

  const label = text.match(LABEL_RE);
  if (label) {
    const times = parseTimeRange(label[1]);
    // "5 - 7 pm" reads as 7 PM alone, so a range must come back with an end
    const looksLikeRange = new RegExp(RANGE_RE.source, 'i').test(label[1]);
    if (times && (times.end || !looksLikeRange)) return { ...toIso(times), how: `"${label[0].trim().slice(0, 60)}"` };
  }

  // A page that shows several different time ranges (agendas, other events)
  // is ambiguous, so only a single distinct range counts.
  const ranges = new Set([...text.matchAll(RANGE_RE)].map(m => m[0].replace(/\s+/g, ' ').toLowerCase()));
  if (ranges.size === 1) {
    const only = [...ranges][0];
    const times = parseTimeRange(only);
    if (times && times.end) return { ...toIso(times), how: `"${only}"` };
  }
  return null;
}

/**
 * @param {object} page   { text, jsonLd: string[] } read from the event page
 * @param {string} start  the event's stored start, e.g. 2027-01-28T00:00:00-08:00
 * @returns {{start: string, end: string|null, how: string} | null}
 */
export function findEventTime(page, start) {
  const ymd = (start || '').slice(0, 10);
  if (!DAY_RE.test(ymd)) return null;
  return fromJsonLd(page.jsonLd || [], ymd) || fromText(page.text || '', ymd);
}
