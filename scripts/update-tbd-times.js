#!/usr/bin/env node
// Fill in times for calendar events whose source listed only a date.
//
// Events marked "time_tbd": true show as "Time TBD" on the calendar. Each
// weekly harvest looks for their time in two places:
//   1. This week's harvest (data/events-pending.json): if the source listing
//      now shows a time for the same event, use it.
//   2. The event's own page (registration_url), for sources such as EDCO whose
//      listing never shows times. See scripts/lib/find-event-time.js.
// When a time is found it is copied onto the calendar event in
// data/events.json, time_tbd is removed and the change is logged.
// Run it after the harvesters and before scripts/filter-pending.js.
//
// Options: --no-pages skips step 2 (no web requests).
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { findEventTime } from './lib/find-event-time.js';

const require = createRequire(import.meta.url);
const { matchKey } = require('./lib/match-key.cjs');
const dataDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../data');
const file = name => path.join(dataDir, name);
const read = (name, fallback) => fs.existsSync(file(name)) ? JSON.parse(fs.readFileSync(file(name), 'utf-8')) : fallback;
const write = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data, null, 2));

const hasTime = e => e && e.start && !e.time_tbd && !e.start.includes('T00:00:00');
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
const checkPages = !process.argv.includes('--no-pages');

const calendar = read('events.json', { events: [] });
const pending = read('events-pending.json', { events: [] });
const changelog = read('changelog.json', { changes: [] });

// Index this week's harvest by id and by title + date
const byId = new Map();
const byKey = new Map();
for (const e of pending.events || []) {
  byId.set(e.id, e);
  byKey.set(matchKey(e.title, e.start), e);
}

const now = new Date();
const tbd = (calendar.events || []).filter(e => e.time_tbd && new Date(e.end || e.start) >= now);
const filled = [];
const stillTbd = [];
const usedPending = new Set();

function fill(ev, found, how) {
  ev.start = found.start;
  ev.end = found.end || null;
  ev.last_verified = today;
  delete ev.time_tbd;
  filled.push({ ev, how });
  changelog.changes = changelog.changes || [];
  changelog.changes.unshift({
    action: 'edited',
    eventId: ev.id,
    eventTitle: ev.title,
    timestamp: new Date().toISOString(),
    details: { start: ev.start, end: ev.end },
    note: `Time filled in by weekly harvest (${how})`
  });
}

// Step 1: this week's harvest
const needPage = [];
for (const ev of tbd) {
  const fresh = byId.get(ev.id) || byKey.get(matchKey(ev.title, ev.start));
  if (fresh) {
    ev.last_verified = today;
    usedPending.add(fresh); // already on the calendar, so not a new event either way
  }
  if (hasTime(fresh)) fill(ev, fresh, 'source listing now shows a time');
  else needPage.push(ev);
}

// Step 2: the event's own page
async function readPages(events) {
  const targets = events.filter(ev => /^https?:\/\//.test(ev.registration_url || '') && ev.registration_url !== ev.source_url);
  if (targets.length === 0) return;
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    console.log('Playwright not available, skipping event pages');
    return;
  }
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    for (const ev of targets) {
      try {
        await page.goto(ev.registration_url, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        const content = {
          text: await page.evaluate(() => document.body ? document.body.innerText : ''),
          jsonLd: await page.$$eval('script[type="application/ld+json"]', ss => ss.map(s => s.textContent)),
        };
        const found = findEventTime(content, ev.start);
        if (found) fill(ev, found, `event page shows ${found.how}`);
      } catch (err) {
        console.log(`  could not read ${ev.registration_url}: ${err.message.split('\n')[0]}`);
      }
      await page.waitForTimeout(1000); // keep requests light
    }
  } finally {
    await browser.close();
  }
}

if (checkPages) await readPages(needPage);
for (const ev of needPage) if (ev.time_tbd) stillTbd.push(ev);

if (filled.length > 0 || tbd.some(e => e.last_verified === today)) {
  calendar.events.sort((a, b) => new Date(a.start) - new Date(b.start));
  write('events.json', calendar);
}
if (filled.length > 0) write('changelog.json', changelog);
if (usedPending.size > 0) {
  pending.events = (pending.events || []).filter(e => !usedPending.has(e));
  write('events-pending.json', pending);
}

const day = s => s.slice(0, 10);
const clock = s => s.slice(11, 16);
console.log(`Times filled in: ${filled.length}`);
for (const { ev, how } of filled) console.log(`  ✓ ${ev.title} ${day(ev.start)} now starts ${clock(ev.start)} (${how})`);
console.log(`Still waiting for a time: ${stillTbd.length}`);
for (const ev of stillTbd) console.log(`  … ${ev.title} ${day(ev.start)} (${ev.registration_url || ev.source_url || 'no link'})`);

// Show the same list on the GitHub Actions run page
if (process.env.GITHUB_STEP_SUMMARY) {
  const lines = ['### Event times', '', `${filled.length} filled in, ${stillTbd.length} still to be announced.`, ''];
  for (const { ev } of filled) lines.push(`- Filled in: ${ev.title}, ${day(ev.start)} at ${clock(ev.start)}`);
  for (const ev of stillTbd) lines.push(`- Time TBD: ${ev.title}, ${day(ev.start)}`);
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n\n');
}
