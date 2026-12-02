// Publish a whole review session at once.
//
// The admin marks each pending event Approve or Reject on the Pending tab, then
// clicks Publish. This function applies every decision and saves all four data
// files (events, changelog, pending, rejected) in ONE GitHub commit, so Netlify
// rebuilds the public calendar once instead of two or three times per event.
//
// Body: { approve: [ { originalId, event } ], reject: [ originalId ] }
const { requireAdmin } = require('./_shared/auth');
const { matchKey } = require('./_shared/match-key');

const FILES = {
  events: 'data/events.json',
  changelog: 'data/changelog.json',
  pending: 'data/events-pending.json',
  rejected: 'data/events-rejected.json'
};

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'Method not allowed' });
  }
  const denied = requireAdmin(event);
  if (denied) return denied;
  if (!process.env.GITHUB_TOKEN) {
    return json(500, { error: 'GITHUB_TOKEN not configured' });
  }

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return json(400, { error: 'Invalid JSON', message: 'Invalid JSON' });
  }
  const approve = Array.isArray(body.approve) ? body.approve : [];
  const reject = Array.isArray(body.reject) ? body.reject.filter(id => typeof id === 'string') : [];
  for (const item of approve) {
    const ev = item && item.event;
    if (!ev || !ev.title || !ev.start || !/^\d{4}-\d{2}-\d{2}T/.test(ev.start)) {
      const msg = `Every approved event needs a title and a start date (problem with "${(ev && ev.title) || 'untitled'}")`;
      return json(400, { error: msg, message: msg });
    }
  }
  if (approve.length === 0 && reject.length === 0) {
    return json(400, { error: 'Nothing to publish', message: 'Nothing to publish' });
  }

  try {
    // If someone else commits to main while we work (for example the weekly
    // harvest), start over from the new state rather than overwrite it.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await publishOnce(approve, reject);
      if (result !== 'conflict') return json(200, { success: true, ...result });
    }
    throw new Error('The data changed on GitHub three times while publishing. Please try again.');
  } catch (error) {
    console.error('Error publishing review:', error);
    return json(500, { error: 'Failed to publish', message: error.message });
  }
};

async function publishOnce(approve, reject) {
  const ref = await gh('GET', 'git/ref/heads/main');
  const headSha = ref.object.sha;
  const headCommit = await gh('GET', `git/commits/${headSha}`);

  const [eventsJson, changelog, pending, rejected] = await Promise.all([
    readFile(FILES.events, headSha, { events: [] }),
    readFile(FILES.changelog, headSha, { changes: [] }),
    readFile(FILES.pending, headSha, { events: [] }),
    readFile(FILES.rejected, headSha, { events: [] })
  ]);
  eventsJson.events = eventsJson.events || [];
  changelog.changes = changelog.changes || [];
  pending.events = pending.events || [];
  rejected.events = rejected.events || [];

  const now = new Date().toISOString();
  const day = today();
  const added = [];
  const skipped = [];
  const removeFromPending = new Set();

  for (const { originalId, event: ev } of approve) {
    const newEvent = {
      ...ev,
      id: ev.id || generateEventId(ev.organizer, ev.title, ev.start.slice(0, 10)),
      cost: ['free', 'paid', 'unknown'].includes(ev.cost) ? ev.cost : 'unknown',
      status: ev.status === 'needs_review' ? 'confirmed' : (ev.status || 'confirmed'),
      first_seen: ev.first_seen || day,
      last_verified: day
    };
    // "Time TBD" only applies to a date-only start, and is left off when false
    if (newEvent.time_tbd !== true || !newEvent.start.includes('T00:00:00')) delete newEvent.time_tbd;
    removeFromPending.add(originalId || ev.id);
    if (eventsJson.events.some(e => e.id === newEvent.id)) {
      skipped.push({ id: newEvent.id, title: newEvent.title, reason: 'already on the calendar' });
      continue;
    }
    eventsJson.events.push(newEvent);
    added.push(newEvent);
    changelog.changes.unshift({
      action: 'added',
      eventId: newEvent.id,
      eventTitle: newEvent.title,
      timestamp: now,
      details: {
        organizer: newEvent.organizer,
        date: newEvent.start.split('T')[0],
        category: (newEvent.categories || [])[0] || null
      },
      note: 'Approved via admin interface (batch publish)'
    });
  }

  const rejectedTitles = [];
  for (const id of reject) {
    const ev = pending.events.find(e => e.id === id);
    removeFromPending.add(id);
    if (!ev) continue;
    rejectedTitles.push(ev.title);
    const key = matchKey(ev.title, ev.start);
    if (!rejected.events.some(r => r.id === ev.id || r.key === key)) {
      rejected.events.push({
        id: ev.id,
        key,
        title: ev.title,
        start: ev.start,
        organizer: ev.organizer,
        rejected_on: day
      });
    }
  }

  pending.events = pending.events.filter(e => !removeFromPending.has(e.id));
  eventsJson.events.sort((a, b) => new Date(a.start) - new Date(b.start));
  if (changelog.changes.length > 500) changelog.changes = changelog.changes.slice(0, 500);

  const tree = await gh('POST', 'git/trees', {
    base_tree: headCommit.tree.sha,
    tree: [
      [FILES.events, eventsJson],
      [FILES.changelog, changelog],
      [FILES.pending, pending],
      [FILES.rejected, rejected]
    ].map(([path, data]) => ({ path, mode: '100644', type: 'blob', content: JSON.stringify(data, null, 2) }))
  });

  const lines = [
    ...added.map(e => `+ ${e.title} (${e.id})`),
    ...rejectedTitles.map(t => `- rejected: ${t}`)
  ];
  const message = `Review: approved ${added.length}, rejected ${reject.length} pending events\n\n` +
    `${lines.join('\n')}\n\nPublished via admin interface\n\n🤖 Generated with Claude Code`;

  const commit = await gh('POST', 'git/commits', { message, tree: tree.sha, parents: [headSha] });

  // Fast-forward only: fails if main moved since we read it.
  const update = await ghRaw('PATCH', 'git/refs/heads/main', { sha: commit.sha, force: false });
  if (update.status === 422 || update.status === 409) return 'conflict';
  if (!update.ok) throw new Error(`Failed to update main: ${update.status} ${await update.text()}`);

  return {
    commit: commit.sha,
    added: added.map(e => ({ id: e.id, title: e.title })),
    rejected: reject.length,
    skipped,
    remainingPending: pending.events.length
  };
}

// ---- GitHub helpers ----

function repoPath() {
  const owner = process.env.GITHUB_OWNER || 'shulajaron-star';
  const repo = process.env.GITHUB_REPO || 'oregon-events-calendar';
  return `https://api.github.com/repos/${owner}/${repo}`;
}

function ghRaw(method, path, body) {
  return fetch(`${repoPath()}/${path}`, {
    method,
    headers: {
      'Authorization': `Bearer ${process.env.GITHUB_TOKEN}`,
      'Accept': 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
      'User-Agent': 'Oregon Events Admin'
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

async function gh(method, path, body) {
  const res = await ghRaw(method, path, body);
  if (!res.ok) throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function readFile(path, ref, fallback) {
  const res = await ghRaw('GET', `contents/${path}?ref=${ref}`);
  if (res.status === 404) return fallback;
  if (!res.ok) throw new Error(`Failed to read ${path}: ${res.status}`);
  const file = await res.json();
  // The contents API leaves out files over 1 MB; fetch those as a blob instead.
  const b64 = file.content || (await gh('GET', `git/blobs/${file.sha}`)).content;
  return JSON.parse(Buffer.from(b64, 'base64').toString('utf-8'));
}

// ---- small helpers ----

function json(statusCode, data) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) };
}

function today() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
}

function generateEventId(organizer, title, date) {
  const org = (organizer || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '-').substring(0, 20);
  const titleSlug = (title || 'event').toLowerCase().replace(/[^a-z0-9]+/g, '-').substring(0, 30);
  return `${org}-${titleSlug}-${date}`.replace(/^-+|-+$/g, '');
}
