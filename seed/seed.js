// Seeds the demo story "Naina leaves Lumen Pay" into a Jira project.
// Run from this folder:  node seed.js
// Needs Node 18 or newer, and these settings:
//   SITE, PROJECT (default PAY), PRIYA_EMAIL, PRIYA_TOKEN, MY_EMAIL, MY_TOKEN
// All people, companies and events here are fictional.

const { SITE, PROJECT = 'PAY', MY_EMAIL, MY_TOKEN, TEAMMATE_ID } = process.env;
// SOLO=1: no second account. You play the leaver; TEAMMATE_ID (a sample user on
// the demo site) stands in for the colleague.
const SOLO = process.env.SOLO === '1';
const PRIYA_EMAIL = SOLO ? MY_EMAIL : process.env.PRIYA_EMAIL;
const PRIYA_TOKEN = SOLO ? MY_TOKEN : process.env.PRIYA_TOKEN;
if (!SITE || !PRIYA_EMAIL || !PRIYA_TOKEN || !MY_EMAIL || !MY_TOKEN) {
  console.error('Missing settings. Set SITE, PROJECT, PRIYA_EMAIL, PRIYA_TOKEN, MY_EMAIL, MY_TOKEN.');
  process.exit(1);
}
const base = SITE.replace(/\/$/, '');
const auth = {
  priya: 'Basic ' + Buffer.from(`${PRIYA_EMAIL}:${PRIYA_TOKEN}`).toString('base64'),
  me: 'Basic ' + Buffer.from(`${MY_EMAIL}:${MY_TOKEN}`).toString('base64'),
};

async function jira(who, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: auth[who], Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} as ${who} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const TICKETS = [
  { c: 'Billing', creator: 'priya', assignee: 'priya', done: true,
    s: 'Cap payment retries at 7 attempts',
    d: 'Failed card charges are retried automatically. Set a hard cap on the number of retries.',
    comments: [['priya', 'Capping retries at 7 on purpose. The card network flags a merchant after 8 consecutive declines on the same card within 24 hours, and we were blocked once in March. Do NOT raise this above 7.']] },
  { c: 'Billing', creator: 'priya', assignee: 'priya', done: true,
    s: 'Exponential backoff for failed charges',
    d: 'Retry schedule: 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours, 24 hours.',
    comments: [['priya', 'Kept the last step at 24 hours so the final retry usually lands after payday for most customers. Shorter schedules had a much lower recovery rate in our test.']] },
  { c: 'Billing', creator: 'me', assignee: 'priya', done: true,
    s: 'Retry job double-charges when the worker restarts',
    d: 'Two customers were charged twice after a deploy restarted the retry worker.',
    comments: [['priya', 'Root cause: the retry worker sent no idempotency key on the charge call. Fixed for /charges. Gotcha: any new code path that charges a card MUST send the Idempotency-Key header, or this bug comes back.']] },
  { c: 'Billing', creator: 'me', assignee: 'priya', done: false,
    s: 'Billing retries failing for EU cards since Monday',
    d: 'Retry success rate for EU cards dropped from 61% to 12%.',
    comments: [['priya', 'These look like Strong Customer Authentication (3-D Secure) soft declines. We should not retry those at all, they need the customer to approve. Half-done work is on branch billing/sca-skip.']] },
  { c: 'Billing', creator: 'priya', assignee: 'priya', done: false,
    s: 'Idempotency keys for refund endpoints',
    d: 'Done for /refunds and /charges. Still missing on /refunds/partial. Will finish next sprint.',
    comments: [] },
  { c: 'Billing', creator: 'me', assignee: 'me', done: true,
    s: 'Move the invoice run to UTC',
    d: 'Invoice run currently uses server local time.',
    comments: [['priya', 'Careful: the invoice run must finish before the ledger close at 00:30 UTC, otherwise invoices land in the wrong day.']] },
  { c: 'Billing', creator: 'priya', assignee: 'priya', done: true,
    s: 'Alerts for the retry dashboard',
    d: 'Page the on-call engineer when retries start failing.',
    comments: [
      ['priya', 'Sorry for the slow reply, I was at the hospital with my dad most of this week.'],
      ['priya', 'Alert fires when the retry success rate is below 40% over one hour. Lower thresholds were too noisy at night.'],
    ] },
  { c: 'Ledger', creator: 'priya', assignee: 'priya', done: true,
    s: 'ADR: use double-entry bookkeeping for the ledger',
    d: 'Decision: the ledger uses double-entry bookkeeping. Why: every refund and chargeback must be auditable. Single-entry made it impossible to reconcile refunds during the last audit.',
    comments: [['me', 'Approved, thanks for writing this up.']] },
  { c: 'Ledger', creator: 'me', assignee: 'me', done: true,
    s: 'Ledger close job runs at 00:30 UTC',
    d: 'Nightly job that closes the day and locks balances.',
    comments: [['priya', 'Never run backfills between 00:00 and 01:00 UTC. The close job locks the balances table and backfills will time out.']] },
  { c: 'Ledger', creator: 'me', assignee: 'me', done: false,
    s: 'Ledger rounding is wrong for JPY',
    d: 'Amounts in Japanese yen are off by a factor of 100.',
    comments: [['priya', 'JPY has no minor units. Use the currency exponent table instead of dividing by 100 everywhere.']] },
  { c: 'Webhooks', creator: 'priya', assignee: 'priya', done: true,
    s: 'Webhook deliveries retry with jitter',
    d: 'Spread out webhook retries so merchants are not flooded.',
    comments: [['priya', 'Gotcha: never deploy the webhooks service on the 1st of the month. The reconciliation batch replays every webhook from the previous month that day, and a deploy drops the in-flight queue.']] },
  { c: 'Webhooks', creator: 'priya', assignee: 'priya', done: true,
    s: 'Sign outgoing webhooks with HMAC',
    d: 'Merchants need to verify webhooks came from us.',
    comments: [['priya', 'We sign with SHA-256 and allow a 5 minute timestamp tolerance. It was 1 minute at first, but merchants with clock drift rejected valid webhooks.']] },
  { c: 'Webhooks', creator: 'priya', assignee: 'priya', done: false,
    s: 'Webhook dead-letter queue grows without limit',
    d: 'Failed webhooks are kept forever in the dead-letter queue.',
    comments: [['priya', 'Plan: 14 day retention on the dead-letter queue, then archive. Not started yet.']] },
  { c: 'Webhooks', creator: 'priya', assignee: 'priya', done: false,
    s: 'Document the webhook replay endpoint',
    d: 'Support keeps asking how to replay a webhook for a merchant.',
    comments: [] },
  { c: 'Fraud', creator: 'me', assignee: 'me', done: true,
    s: 'Fraud score threshold for new merchants',
    d: 'Choose the score above which new-merchant payments are held for review.',
    comments: [['priya', 'We picked 0.82. At 0.80 false positives doubled for marketplace merchants in the two week test.']] },
  { c: 'Fraud', creator: 'me', assignee: null, done: false,
    s: 'Block disposable email domains at signup',
    d: 'Lots of fraud signups use throwaway email addresses.',
    comments: [] },
  { c: null, creator: 'me', assignee: 'me', done: false, labels: ['hr'],
    s: 'Leave handover arrangement',
    d: 'Private HR arrangement about Naina\'s leave. Not engineering content.',
    comments: [] },
];

if (SOLO) {
  for (const t of TICKETS) {
    t.d = t.d.replace("Naina's leave", "a teammate's leave");
    // Only the leaver can write comments here, so the colleague's are dropped.
    t.comments = t.comments
      .filter(([who]) => who === 'priya')
      .map(([who, text]) => [who, text.replace('I was at the hospital with my dad', 'I was on annual leave')]);
  }
}

async function main() {
  const me = await jira('me', 'GET', '/rest/api/2/myself');
  const priya = await jira('priya', 'GET', '/rest/api/2/myself');
  const ids = { me: SOLO ? TEAMMATE_ID : me.accountId, priya: priya.accountId };
  console.log(SOLO ? `Leaver: ${me.displayName}.` : `You: ${me.displayName}. Leaving engineer: ${priya.displayName}.`);

  const existing = await jira('me', 'GET', `/rest/api/2/project/${PROJECT}/components`);
  const have = new Set(existing.map((c) => c.name));
  for (const name of ['Billing', 'Ledger', 'Webhooks', 'Fraud']) {
    if (!have.has(name)) {
      await jira('me', 'POST', '/rest/api/2/component', { name, project: PROJECT });
      console.log(`Created component ${name}`);
    }
  }

  for (const t of TICKETS) {
    const fields = {
      project: { key: PROJECT },
      issuetype: { name: 'Task' },
      summary: t.s,
      description: t.d,
      labels: t.labels || [],
    };
    if (t.c) fields.components = [{ name: t.c }];
    const created = await jira(t.creator, 'POST', '/rest/api/2/issue', { fields });
    const key = created.key;
    if (SOLO && t.creator === 'me' && ids.me) {
      try {
        await jira('me', 'PUT', `/rest/api/2/issue/${key}`, { fields: { reporter: { id: ids.me } } });
      } catch (e) {
        console.log(`  (${key}: could not set the reporter, you stay the reporter)`);
      }
    }
    if (t.assignee && ids[t.assignee]) {
      await jira('me', 'PUT', `/rest/api/2/issue/${key}/assignee`, { accountId: ids[t.assignee] });
    }
    for (const [who, text] of t.comments) {
      await jira(who, 'POST', `/rest/api/2/issue/${key}/comment`, { body: text });
    }
    if (t.done) {
      const { transitions } = await jira('me', 'GET', `/rest/api/2/issue/${key}/transitions`);
      const done = transitions.find((x) => x.to && x.to.statusCategory && x.to.statusCategory.key === 'done');
      if (done) await jira('me', 'POST', `/rest/api/2/issue/${key}/transitions`, { transition: { id: done.id } });
      else console.log(`  (could not find a Done transition for ${key}, close it by hand)`);
    }
    console.log(`${key}  ${t.s}`);
  }
  console.log('\nDone. Open the project in Jira to check the tickets.');
}

main().catch((e) => {
  console.error('Seeding stopped:', e.message);
  process.exit(1);
});
