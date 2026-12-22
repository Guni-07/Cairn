// Cairn: Rovo agent actions + a Jira trigger.
//
// What it does
// - Reads a departed (or departing) person's published Jira work, only after
//   consent, and only what the person asking can see (asUser).
// - Exit interview: the leaver answers questions about gaps; an answer is
//   saved ONLY when the leaver themselves approves it.
// - Warns before a mistake is repeated: when a new ticket is created, it
//   checks it against past decisions and posts a warning comment. A human
//   then accepts or overrides it, and the reason is saved.
//
// Stored (all with an expiry): consent records, approved interview answers,
// warnings and human decisions. Ticket text is never copied into storage.

import api, { route } from '@forge/api';
import { kvs, WhereConditions } from '@forge/kvs';

const MAX_TICKETS = 40; // tickets per person sent to the agent
const EXCERPT_CHARS = 500;
const SKIP_LABELS = ['hr', 'confidential', 'personal', 'private'];
const GHOST_LABEL = 'ghost-handover';
const DECISION_TTL_DAYS = 365;

// Kept narrow on purpose: words like "health check" or "Visa" (the card
// network) are normal in engineering tickets and must not be dropped.
const PERSONAL_WORDS =
  /\b(medical|sick leave|sick day|maternity|paternity|parental leave|annual leave|vacation|holiday plans|mental health|health issue|hospital|surgery|therapy|diagnos\w*|pregnan\w*|salary|pay rise|divorce|funeral|bereavement|performance review|performance improvement plan|disciplinary|grievance|resignation|notice period)\b/i;

// Words that signal reasoning or a warning worth surfacing.
const GUIDANCE_WORDS =
  /\b(never|don't|do not|must|careful|gotcha|because|on purpose|decided|decision|why|avoid|instead|root cause|warning|always)\b/i;

const STOP_WORDS = new Set(
  'the a an and or but if then than this that these those to of in on at for from with by as is are was were be been being it its we our you your they them their he she his her i me my not no yes do does did done can could should would will just so very also into over under about after before when where which who what how all any some more most other only same such too up down out off again once here there per via'.split(' ')
);

// ---------- small helpers ----------

const clean = (text) =>
  (text || '')
    .replace(/\{code[^}]*\}[\s\S]*?\{code\}/g, '[code]')
    .replace(/\s+/g, ' ')
    .trim();

const excerpt = (text, max = EXCERPT_CHARS) => {
  const t = clean(text);
  return t.length > max ? `${t.slice(0, max)}...` : t;
};

const isPersonal = (text) => PERSONAL_WORDS.test(text || '');
const normaliseProject = (p) => (p || '').trim().toUpperCase();
const daysFromNow = (d) => new Date(Date.now() + d * 86400000).toISOString();

const consentKey = (accountId, projectKey) => `consent:${projectKey}:${accountId}`;
const noteKeyPrefix = (accountId, projectKey) => `note:${projectKey}:${accountId}:`;
const decisionKey = (projectKey, issueKey) => `decision:${projectKey}:${issueKey}`;
const warningKey = (projectKey, issueKey) => `warning:${projectKey}:${issueKey}`;

// Who is calling an action. Read from the platform context, never from inputs.
const callerId = (payload, context) =>
  (context && context.principal && context.principal.accountId) ||
  (context && context.accountId) ||
  (payload && payload.context && payload.context.accountId) ||
  null;

const words = (text) =>
  new Set(
    clean(text)
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
      .map(stem)
  );

// Very small stemmer so "retries", "retry" and "retrying" match.
function stem(w) {
  if (w.length <= 4) return w;
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  return w.replace(/(ing|ed|es|s)$/, '');
}

// as: 'user' (respects the caller's permissions) or 'app' (used only by the trigger)
function jira(as) {
  return as === 'app' ? api.asApp() : api.asUser();
}

async function jiraGet(as, path) {
  const res = await jira(as).requestJira(path, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Jira returned ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}

async function jiraPost(as, path, body, method = 'POST') {
  const res = await jira(as).requestJira(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) throw new Error(`Jira returned ${res.status}: ${text.slice(0, 300)}`);
  return data;
}

async function siteUrl(as = 'user') {
  const info = await jiraGet(as, route`/rest/api/2/serverInfo`);
  return info.baseUrl;
}

async function findUser(personName, as = 'user') {
  const query = (personName || '').trim();
  if (!query) return { error: 'No person name was given.' };
  const users = await jiraGet(as, route`/rest/api/2/user/search?query=${query}&maxResults=10`);
  const people = (users || []).filter((u) => u.accountType === 'atlassian');
  if (people.length === 0) return { error: `No Jira user found matching "${query}".` };
  const exact = people.filter((u) => (u.displayName || '').toLowerCase() === query.toLowerCase());
  if (exact.length === 1) return { user: exact[0] };
  if (people.length === 1) return { user: people[0] };
  return {
    error: `More than one person matches "${query}". Ask which one: ${people.map((u) => u.displayName).join(', ')}.`,
  };
}

async function searchIssues(as, jql, fields, max) {
  const data = await jiraGet(as, route`/rest/api/2/search/jql?jql=${jql}&maxResults=${max}&fields=${fields}`);
  return data.issues || [];
}

async function listByPrefix(prefix, max = 100) {
  const out = [];
  let cursor;
  do {
    let q = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(Math.min(max, 100));
    if (cursor) q = q.cursor(cursor);
    const page = await q.getMany();
    for (const r of page.results || []) out.push(r);
    cursor = page.nextCursor;
  } while (cursor && out.length < max);
  return out.filter((r) => !r.value || !r.value.expiresAt || new Date(r.value.expiresAt) > new Date());
}

async function activeConsent(accountId, projectKey) {
  const c = await kvs.get(consentKey(accountId, projectKey));
  if (!c || new Date(c.expiresAt) < new Date()) return null;
  return c;
}

async function startRead(payload) {
  const projectKey = normaliseProject(payload.projectKey);
  if (!projectKey) return { error: 'No Jira project key was given.' };
  const found = await findUser(payload.personName);
  if (found.error) return { error: found.error };
  const consent = await activeConsent(found.user.accountId, projectKey);
  if (!consent) {
    return {
      error:
        `No active consent for ${found.user.displayName} in ${projectKey}. ` +
        'Ask the user who approved this and why, then call record-consent.',
      consentMissing: true,
    };
  }
  return { projectKey, user: found.user, consent };
}

// Collects a person's published work in one project.
async function collectWork(as, projectKey, user, base) {
  const id = user.accountId;
  const fields = 'summary,status,components,labels,description,comment,assignee,reporter,resolution,security';
  const owned = await searchIssues(
    as,
    `project = "${projectKey}" AND (assignee was "${id}" OR reporter = "${id}") ORDER BY updated DESC`,
    fields,
    MAX_TICKETS
  );
  const recent = await searchIssues(as, `project = "${projectKey}" AND updated >= -365d ORDER BY updated DESC`, fields, 100);
  const ownedKeys = new Set(owned.map((o) => o.key));

  const seen = new Set();
  const items = [];
  let skipped = 0;
  for (const issue of [...owned, ...recent]) {
    if (seen.has(issue.key) || items.length >= MAX_TICKETS) continue;
    seen.add(issue.key);
    const f = issue.fields || {};
    const labels = (f.labels || []).map((l) => l.toLowerCase());
    if (labels.some((l) => SKIP_LABELS.includes(l))) { skipped += 1; continue; }
    // When reading as the app, never quote tickets that have issue-level security.
    if (as === 'app' && f.security) continue;

    const comments = ((f.comment && f.comment.comments) || [])
      .filter((c) => c.author && c.author.accountId === id)
      .filter((c) => { if (isPersonal(c.body)) { skipped += 1; return false; } return true; })
      .slice(-4)
      .map((c) => ({ date: (c.created || '').slice(0, 10), text: excerpt(c.body) }));

    const wasOwner =
      (f.assignee && f.assignee.accountId === id) || (f.reporter && f.reporter.accountId === id) || ownedKeys.has(issue.key);
    if (!wasOwner && comments.length === 0) continue;

    items.push({
      key: issue.key,
      url: `${base}/browse/${issue.key}`,
      summary: f.summary,
      status: f.status ? f.status.name : '',
      open: !f.resolution,
      components: (f.components || []).map((c) => c.name),
      theirRole:
        f.assignee && f.assignee.accountId === id ? 'assignee'
          : f.reporter && f.reporter.accountId === id ? 'reporter'
            : wasOwner ? 'former assignee' : 'commenter',
      description: wasOwner && !isPersonal(f.description) ? excerpt(f.description) : '',
      theirComments: comments,
    });
  }
  await attachLinks(as, items);
  return { items, skipped };
}

// Links that people attached to a ticket (Confluence pages, pull requests, docs).
// Read through Jira's own remote-link API, so no extra permissions are needed.
// Cairn cites the title and address; it does not read the linked page itself.
function linkSource(url, app) {
  const u = (url || '').toLowerCase();
  if ((app && /confluence/i.test(app)) || u.includes('/wiki/')) return 'Confluence';
  if (u.includes('bitbucket.org')) return 'Bitbucket';
  if (u.includes('github.com')) return 'GitHub';
  if (app) return app;
  try { return new URL(url).hostname; } catch (e) { return 'link'; }
}

async function attachLinks(as, items) {
  await Promise.all(items.map(async (item) => {
    try {
      const rows = await jiraGet(as, route`/rest/api/2/issue/${item.key}/remotelink`);
      item.links = (rows || [])
        .map((r) => {
          const o = r.object || {};
          const app = r.application && r.application.name;
          return { title: clean(o.title || o.url || '').slice(0, 120), url: o.url || '', source: linkSource(o.url, app) };
        })
        .filter((l) => l.url && /^https?:\/\//i.test(l.url) && !isPersonal(l.title))
        .slice(0, 5);
    } catch (e) {
      item.links = [];
    }
  }));
}

async function approvedNotes(projectKey, accountId) {
  const rows = await listByPrefix(noteKeyPrefix(accountId, projectKey), 100);
  return rows.map((r) => r.value);
}

async function pastDecisions(projectKey) {
  const rows = await listByPrefix(`decision:${projectKey}:`, 100);
  return rows.map((r) => r.value);
}

// Everything Cairn knows in a project, as small searchable items.
async function projectKnowledge(as, projectKey, excludeKey) {
  const base = await siteUrl(as);
  const consents = await listByPrefix(`consent:${projectKey}:`, 20);
  const knowledge = [];
  for (const { value: c } of consents) {
    const user = { accountId: c.personAccountId, displayName: c.person };
    const { items } = await collectWork(as, projectKey, user, base);
    for (const t of items) {
      if (t.key === excludeKey) continue;
      const texts = [...t.theirComments.map((x) => x.text), t.description].filter(Boolean);
      for (const text of texts) {
        knowledge.push({ kind: 'past work', person: c.person, key: t.key, url: t.url, summary: t.summary, components: t.components, text, links: t.links || [] });
      }
    }
    for (const n of await approvedNotes(projectKey, c.personAccountId)) {
      knowledge.push({
        kind: 'exit interview (approved by the person)', person: n.person, key: n.relatedTicket || '',
        url: n.relatedTicket ? `${base}/browse/${n.relatedTicket}` : '', summary: n.topic,
        components: n.component ? [n.component] : [], text: n.answer, approvedAt: n.approvedAt,
      });
    }
  }
  for (const d of await pastDecisions(projectKey)) {
    if (d.issueKey === excludeKey || !d.reason) continue;
    knowledge.push({
      kind: `human decision (${d.decision})`, person: d.decidedByName || 'a teammate', key: d.issueKey,
      url: `${base}/browse/${d.issueKey}`, summary: d.issueSummary || '', components: d.components || [], text: d.reason,
    });
  }
  return knowledge;
}

// Simple, explainable matching: shared words, a bonus for the same component
// and for text that carries a warning or a reason.
function rank(knowledge, text, components = [], limit = 5) {
  const target = words(text);
  const comps = new Set(components.map((c) => c.toLowerCase()));
  return knowledge
    .map((k) => {
      const kw = words(`${k.summary} ${k.text} ${(k.links || []).map((l) => l.title).join(' ')}`);
      const shared = [...target].filter((w) => kw.has(w));
      let score = shared.length;
      if (k.components.some((c) => comps.has(c.toLowerCase()))) score += 2;
      if (GUIDANCE_WORDS.test(k.text)) score += 1;
      if (k.kind !== 'past work') score += 1;
      return { ...k, score, sharedWords: shared.slice(0, 8) };
    })
    .filter((k) => k.sharedWords.length >= 2 && k.score >= 4)
    .sort((a, b) => b.score - a.score)
    .filter((k, i, all) => all.findIndex((x) => x.key === k.key && x.kind === k.kind) === i) // one per ticket
    .slice(0, limit);
}

// ---------- consent ----------

export async function recordConsent(payload, context) {
  try {
    const projectKey = normaliseProject(payload.projectKey);
    const found = await findUser(payload.personName);
    if (found.error) return { ok: false, message: found.error };
    let days = Number(payload.expiresInDays) || 180;
    days = Math.min(365, Math.max(1, Math.round(days)));
    const record = {
      person: found.user.displayName,
      personAccountId: found.user.accountId,
      projectKey,
      reason: (payload.reason || '').slice(0, 300),
      approvedByAccountId: callerId(payload, context) || 'unknown',
      approvedAt: new Date().toISOString(),
      expiresAt: daysFromNow(days),
    };
    await kvs.set(consentKey(found.user.accountId, projectKey), record, { ttl: { unit: 'DAYS', value: days } });
    return { ok: true, message: `Consent recorded for ${record.person} in ${projectKey}. It expires on ${record.expiresAt.slice(0, 10)}.`, consent: record };
  } catch (e) {
    console.error('recordConsent failed', e);
    return { ok: false, message: `Could not record consent: ${e.message}` };
  }
}

// ---------- reading ----------

export async function getKnowledgeSources(payload) {
  try {
    const start = await startRead(payload);
    if (start.error) return { ok: false, ...start };
    const { projectKey, user, consent } = start;
    const base = await siteUrl();
    const { items, skipped } = await collectWork('user', projectKey, user, base);
    const notes = await approvedNotes(projectKey, user.accountId);
    // Gaps: tickets they owned where they never wrote down a reason, plus open work.
    const gaps = items
      .filter((t) => t.theirRole !== 'commenter')
      .filter((t) => t.open || !GUIDANCE_WORDS.test([t.description, ...t.theirComments.map((c) => c.text)].join(' ')))
      .filter((t) => !notes.some((n) => n.relatedTicket === t.key))
      .slice(0, 8)
      .map((t) => ({ key: t.key, url: t.url, summary: t.summary, open: t.open, components: t.components }));
    return {
      ok: true,
      person: user.displayName,
      projectKey,
      consentExpires: consent.expiresAt.slice(0, 10),
      ticketCount: items.length,
      skippedForPrivacy: skipped,
      note: 'Only cite these tickets and approved notes. Anything not covered here is unknown.',
      tickets: items,
      approvedInterviewNotes: notes.map((n) => ({
        topic: n.topic, component: n.component, answer: n.answer, relatedTicket: n.relatedTicket,
        url: n.relatedTicket ? `${base}/browse/${n.relatedTicket}` : '', approvedAt: n.approvedAt.slice(0, 10),
      })),
      knowledgeGaps: gaps,
    };
  } catch (e) {
    console.error('getKnowledgeSources failed', e);
    return { ok: false, message: `Could not read Jira: ${e.message}` };
  }
}

export async function getHandoverRisks(payload) {
  try {
    const start = await startRead(payload);
    if (start.error) return { ok: false, ...start };
    const { projectKey, user } = start;
    const id = user.accountId;
    const base = await siteUrl();
    const orphans = await searchIssues(
      'user',
      `project = "${projectKey}" AND assignee = "${id}" AND statusCategory != Done ORDER BY priority DESC`,
      'summary,status,components,priority',
      50
    );
    const recent = await searchIssues('user', `project = "${projectKey}" AND updated >= -365d ORDER BY updated DESC`, 'components,assignee,reporter,comment', 100);
    const people = {};
    for (const issue of recent) {
      const f = issue.fields || {};
      const comps = (f.components || []).map((c) => c.name);
      if (comps.length === 0) comps.push('(no component)');
      const contributors = [f.assignee, f.reporter, ...((f.comment && f.comment.comments) || []).map((c) => c.author)].filter((p) => p && p.accountId);
      for (const comp of comps) {
        if (!people[comp]) people[comp] = new Map();
        for (const p of contributors) people[comp].set(p.accountId, p.displayName);
      }
    }
    const busFactor = Object.entries(people)
      .map(([component, map]) => ({
        component, people: map.size, names: [...map.values()], includesPerson: map.has(id),
        risk: map.size <= 1 ? 'critical' : map.size === 2 ? 'high' : 'ok',
      }))
      .filter((c) => c.includesPerson)
      .sort((a, b) => a.people - b.people);
    return {
      ok: true,
      person: user.displayName,
      projectKey,
      orphanedTickets: orphans.map((i) => ({
        key: i.key, url: `${base}/browse/${i.key}`, summary: i.fields.summary,
        status: i.fields.status ? i.fields.status.name : '', components: (i.fields.components || []).map((c) => c.name),
      })),
      busFactor,
    };
  } catch (e) {
    console.error('getHandoverRisks failed', e);
    return { ok: false, message: `Could not read Jira: ${e.message}` };
  }
}

// ---------- exit interview (B) ----------

// Saves one interview answer. Only the leaver themselves can approve and save
// their own answer: the caller must BE that person.
export async function saveInterviewAnswer(payload, context) {
  try {
    const start = await startRead(payload);
    if (start.error) return { ok: false, ...start };
    const { projectKey, user, consent } = start;
    const caller = callerId(payload, context);
    if (!caller || caller !== user.accountId) {
      return {
        ok: false,
        message: `Only ${user.displayName} can approve and save their own interview answers. Ask them to open this chat while logged in as themselves.`,
      };
    }
    const answer = (payload.answer || '').trim();
    if (!answer) return { ok: false, message: 'The answer is empty.' };
    if (isPersonal(answer)) return { ok: false, message: 'This answer mentions personal matters, so it was not saved. Keep answers to the work.' };
    const daysLeft = Math.max(1, Math.ceil((new Date(consent.expiresAt) - Date.now()) / 86400000));
    const note = {
      person: user.displayName,
      personAccountId: user.accountId,
      projectKey,
      topic: (payload.topic || '').slice(0, 200),
      component: (payload.component || '').slice(0, 60),
      answer: answer.slice(0, 1000),
      relatedTicket: (payload.relatedTicket || '').trim().toUpperCase(),
      approvedAt: new Date().toISOString(),
      expiresAt: consent.expiresAt,
    };
    await kvs.set(`${noteKeyPrefix(user.accountId, projectKey)}${Date.now()}`, note, { ttl: { unit: 'DAYS', value: daysLeft } });
    return { ok: true, message: `Saved, approved by ${user.displayName}. It expires with the consent on ${consent.expiresAt.slice(0, 10)}.`, note };
  } catch (e) {
    console.error('saveInterviewAnswer failed', e);
    return { ok: false, message: `Could not save the answer: ${e.message}` };
  }
}

// ---------- warning before repeating a mistake (C) ----------

// Checks a planned approach (or a ticket) against everything Cairn knows in the project.
export async function checkApproach(payload) {
  try {
    const projectKey = normaliseProject(payload.projectKey);
    if (!projectKey) return { ok: false, message: 'No Jira project key was given.' };
    let text = payload.approach || '';
    let components = [];
    const issueKey = (payload.issueKey || '').trim().toUpperCase();
    if (issueKey) {
      const issue = await jiraGet('user', route`/rest/api/2/issue/${issueKey}?fields=summary,description,components`);
      text = `${issue.fields.summary} ${issue.fields.description || ''} ${text}`;
      components = (issue.fields.components || []).map((c) => c.name);
    }
    if (!text.trim()) return { ok: false, message: 'Describe the planned approach or give a ticket key.' };
    const knowledge = await projectKnowledge('user', projectKey, issueKey);
    if (knowledge.length === 0) {
      return { ok: true, matches: [], message: `Cairn has no consented memories in ${projectKey} yet.` };
    }
    const matches = rank(knowledge, text, components, 8);
    return {
      ok: true,
      projectKey,
      issueKey: issueKey || null,
      matches,
      note: matches.length
        ? 'Explain any conflict with these, cite them, suggest a better approach, then let the human decide (record-decision).'
        : 'Nothing in past work matches. Say so; do not invent conflicts.',
    };
  } catch (e) {
    console.error('checkApproach failed', e);
    return { ok: false, message: `Could not check: ${e.message}` };
  }
}

// A human accepts or overrides Cairn's warning. The reason is saved and posted on the ticket.
export async function recordDecision(payload, context) {
  try {
    const issueKey = (payload.issueKey || '').trim().toUpperCase();
    const decision = (payload.decision || '').toLowerCase().startsWith('over') ? 'overridden' : 'accepted';
    const reason = (payload.reason || '').trim();
    if (!issueKey) return { ok: false, message: 'Which ticket is this decision about?' };
    if (decision === 'overridden' && reason.length < 10) {
      return { ok: false, message: 'Overriding a warning needs a reason (at least a short sentence).' };
    }
    const issue = await jiraGet('user', route`/rest/api/2/issue/${issueKey}?fields=summary,components,project`);
    const projectKey = issue.fields.project.key;
    const caller = callerId(payload, context);
    let callerName = 'a teammate';
    if (caller) {
      try {
        const u = await jiraGet('user', route`/rest/api/2/user?accountId=${caller}`);
        callerName = u.displayName || callerName;
      } catch (e) { /* name is only for display */ }
    }
    const warning = await kvs.get(warningKey(projectKey, issueKey));
    const record = {
      issueKey,
      projectKey,
      issueSummary: issue.fields.summary,
      components: (issue.fields.components || []).map((c) => c.name),
      decision,
      reason: reason.slice(0, 1000),
      warnedAbout: warning ? warning.matchedKeys : [],
      decidedByAccountId: caller,
      decidedByName: callerName,
      decidedAt: new Date().toISOString(),
      expiresAt: daysFromNow(DECISION_TTL_DAYS),
    };
    await kvs.set(decisionKey(projectKey, issueKey), record, { ttl: { unit: 'DAYS', value: DECISION_TTL_DAYS } });
    const body =
      decision === 'overridden'
        ? `Cairn warning overridden by ${callerName}. Reason: ${record.reason}`
        : `Cairn warning accepted by ${callerName}.${record.reason ? ` Note: ${record.reason}` : ''}`;
    await jiraPost('user', route`/rest/api/2/issue/${issueKey}/comment`, { body });
    return { ok: true, message: `Recorded: warning ${decision} on ${issueKey}. The reason is saved and posted on the ticket.`, record };
  } catch (e) {
    console.error('recordDecision failed', e);
    return { ok: false, message: `Could not record the decision: ${e.message}` };
  }
}

// Jira trigger: runs by itself when a ticket is created. Nobody has to ask.
export async function onIssueCreated(event) {
  try {
    const issueKey = event && event.issue && event.issue.key;
    if (!issueKey) return;
    const issue = await jiraGet('app', route`/rest/api/2/issue/${issueKey}?fields=summary,description,components,labels,project`);
    const f = issue.fields || {};
    const labels = (f.labels || []).map((l) => l.toLowerCase());
    if (labels.includes(GHOST_LABEL) || labels.some((l) => SKIP_LABELS.includes(l))) return;
    const projectKey = f.project.key;
    const knowledge = await projectKnowledge('app', projectKey, issueKey);
    if (knowledge.length === 0) return;
    const matches = rank(knowledge, `${f.summary} ${f.description || ''}`, (f.components || []).map((c) => c.name), 3);
    if (matches.length === 0) return;

    await kvs.set(
      warningKey(projectKey, issueKey),
      { issueKey, matchedKeys: matches.map((m) => m.key).filter(Boolean), createdAt: new Date().toISOString() },
      { ttl: { unit: 'DAYS', value: DECISION_TTL_DAYS } }
    );
    const lines = matches.map((m) => {
      const seeAlso = (m.links || []).slice(0, 2).map((l) => `[${l.title.replace(/[|\]\[]/g, ' ')}|${l.url}] (${l.source})`).join(', ');
      return `- ${m.key ? `[${m.key}|${m.url}]` : m.summary} (${m.kind}, ${m.person}): "${excerpt(m.text, 220)}"${seeAlso ? ` See also: ${seeAlso}` : ''}`;
    });
    const body = [
      '*Cairn: check this before you start.*',
      'This ticket looks related to earlier decisions:',
      ...lines,
      '',
      `A human decides. In Rovo chat with Cairn, say "accept the warning on ${issueKey}", or "override the warning on ${issueKey} because ...". The reason is saved for whoever comes next.`,
    ].join('\n');
    await jiraPost('app', route`/rest/api/2/issue/${issueKey}/comment`, { body });
  } catch (e) {
    console.error('onIssueCreated failed', e);
  }
}

// ---------- writing and deleting ----------

export async function createHandoverTicket(payload) {
  try {
    const projectKey = normaliseProject(payload.projectKey);
    let assignee = null;
    if (payload.assigneeName) {
      const found = await findUser(payload.assigneeName);
      if (found.error) return { ok: false, message: found.error };
      assignee = { id: found.user.accountId };
    }
    const data = await jiraPost('user', route`/rest/api/2/issue`, {
      fields: {
        project: { key: projectKey },
        issuetype: { name: 'Task' },
        summary: (payload.summary || 'Handover').slice(0, 250),
        description: `${payload.details || ''}\n\n----\nCreated by Cairn from published Jira work. Check the linked sources before acting.`,
        labels: [GHOST_LABEL],
        ...(assignee ? { assignee } : {}),
      },
    });
    const base = await siteUrl();
    return { ok: true, key: data.key, url: `${base}/browse/${data.key}` };
  } catch (e) {
    console.error('createHandoverTicket failed', e);
    return { ok: false, message: `Could not create the ticket: ${e.message}` };
  }
}

export async function forgetPerson(payload) {
  try {
    const projectKey = normaliseProject(payload.projectKey);
    const found = await findUser(payload.personName);
    if (found.error) return { ok: false, message: found.error };
    const notes = await listByPrefix(noteKeyPrefix(found.user.accountId, projectKey), 500);
    for (const n of notes) await kvs.delete(n.key);
    await kvs.delete(consentKey(found.user.accountId, projectKey));
    return {
      ok: true,
      message: `Deleted the memory for ${found.user.displayName} in ${projectKey}: the consent record and ${notes.length} interview answer(s). Their work can no longer be read through Cairn until consent is recorded again.`,
    };
  } catch (e) {
    console.error('forgetPerson failed', e);
    return { ok: false, message: `Could not delete: ${e.message}` };
  }
}
