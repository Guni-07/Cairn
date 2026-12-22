// Adds three short Confluence pages for the Lumen Pay story and links them to
// the matching PAY tickets, so Cairn can cite them. Run from the app folder:
//   node seed/add-links.js
// It asks for the site, your email and your API token (the token stays hidden).
// Safe to run twice: existing pages and links are reused.
// All people, companies and events here are fictional.
const readline = require('readline');

function ask(q, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Print the question ourselves and mute everything else: readline reprints
    // the whole line, token included, when a long paste wraps.
    if (hidden) { process.stdout.write(q); rl._writeToOutput = () => {}; }
    rl.question(hidden ? '' : q, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); });
  });
}

let SPACE_KEY = 'LUMEN';
const PAGES = [
  {
    title: 'RFC: Payment retry policy',
    tickets: ['Cap payment retries at 7 attempts', 'Exponential backoff for failed charges', 'Retry job double-charges when the worker restarts'],
    body: '<p><strong>Author:</strong> Naina Chaudhary. <strong>Status:</strong> Accepted.</p><h2>Decision</h2><p>Failed charges are retried at most 7 times, with exponential backoff ending in a 24 hour step.</p><h2>Why</h2><p>The card network flags a merchant after 8 consecutive declines on the same card within 24 hours. We were blocked once in March. The 24 hour last step lands after payday for most customers.</p><h2>Rules</h2><ul><li>Do not raise the cap above 7.</li><li>Every code path that charges a card must send the Idempotency-Key header.</li><li>Do not retry 3-D Secure soft declines; they need the customer.</li></ul>',
  },
  {
    title: 'Runbook: Webhooks deploys and month-end replay',
    tickets: ['Webhook deliveries retry with jitter', 'Webhook dead-letter queue grows without limit', 'Document the webhook replay endpoint'],
    body: '<p><strong>Owner:</strong> Naina Chaudhary.</p><h2>Never deploy on the 1st</h2><p>On the 1st of each month the reconciliation batch replays every webhook from the previous month. A deploy that day drops the in-flight queue.</p><h2>Dead-letter queue</h2><p>Planned: 14 day retention, then archive. Not started.</p>',
  },
  {
    title: 'ADR-004: Double-entry ledger',
    tickets: ['ADR: use double-entry bookkeeping for the ledger', 'Ledger close job runs at 00:30 UTC'],
    body: '<p><strong>Author:</strong> Naina Chaudhary. <strong>Status:</strong> Accepted.</p><h2>Decision</h2><p>The ledger uses double-entry bookkeeping so refunds and chargebacks are auditable.</p><h2>Operations</h2><p>The close job runs at 00:30 UTC and locks the balances table. Never run backfills between 00:00 and 01:00 UTC.</p>',
  },
];

async function main() {
  let site = await ask('Site address (like https://one-atlas-p0k3q.atlassian.net): ');
  site = site.replace(/\/+$/, '');
  if (!/^https:\/\//.test(site)) site = `https://${site}`;
  const email = await ask('Your email: ');
  const token = await ask('Your token (paste, then Enter): ', true);
  const project = (await ask('Jira project key [PAY]: ')) || 'PAY';
  const auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');

  async function call(method, path, body, okStatuses = []) {
    const res = await fetch(site + path, {
      method,
      headers: { Authorization: auth, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok && !okStatuses.includes(res.status)) {
      const err = new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data: text ? JSON.parse(text) : {} };
  }

  console.log('\nChecking ...');
  try {
    await call('GET', '/rest/api/2/myself');
  } catch (e) {
    console.log('Stopped: your email or token was not accepted. Nothing was changed.');
    return;
  }
  let anySpace;
  try {
    anySpace = (await call('GET', '/wiki/rest/api/space?limit=1&type=global')).data.results || [];
  } catch (e) {
    console.log('Stopped: this site has no Confluence, or your account cannot use it. Nothing was changed.');
    console.log(`(${e.message})`);
    return;
  }

  // Space
  const space = await call('GET', `/wiki/rest/api/space/${SPACE_KEY}`, null, [404]);
  if (space.status === 404) {
    try {
      await call('POST', '/wiki/rest/api/space', { key: SPACE_KEY, name: 'Lumen Pay Engineering' });
      console.log(`Created Confluence space ${SPACE_KEY}`);
    } catch (e) {
      if (!anySpace.length) throw new Error(`Could not create a Confluence space, and none exists. Create one by hand, then run this again. (${e.message})`);
      SPACE_KEY = anySpace[0].key;
      console.log(`Could not create a new space, so using the existing space ${SPACE_KEY}.`);
    }
  }

  for (const p of PAGES) {
    // Page (reuse if it exists)
    const found = await call('GET', `/wiki/rest/api/content?spaceKey=${SPACE_KEY}&title=${encodeURIComponent(p.title)}&limit=1`);
    let page = found.data.results && found.data.results[0];
    if (!page) {
      page = (await call('POST', '/wiki/rest/api/content', {
        type: 'page', title: p.title, space: { key: SPACE_KEY },
        body: { storage: { value: p.body, representation: 'storage' } },
      })).data;
      console.log(`Created page: ${p.title}`);
    }
    const url = `${site}/wiki${(page._links && page._links.webui) || `/spaces/${SPACE_KEY}/pages/${page.id}`}`;

    // Links on the matching tickets
    for (const summary of p.tickets) {
      const jql = `project = "${project}" AND summary ~ "\\"${summary.replace(/"/g, '')}\\""`;
      const res = await call('GET', `/rest/api/2/search/jql?jql=${encodeURIComponent(jql)}&fields=summary&maxResults=5`);
      const issue = (res.data.issues || []).find((i) => i.fields.summary === summary);
      if (!issue) { console.log(`  (no ticket called "${summary}" in ${project}, skipped)`); continue; }
      await call('POST', `/rest/api/2/issue/${issue.key}/remotelink`, {
        globalId: `ghost-demo:${url}`,
        application: { type: 'com.atlassian.confluence', name: 'Confluence' },
        relationship: 'Documented in',
        object: { url, title: p.title },
      });
      console.log(`  ${issue.key} -> ${p.title}`);
    }
  }
  console.log('\nDone. Open PAY-1 in Jira: the page should be listed under its links.');
}

main().catch((e) => {
  console.error('Stopped:', e.message);
  console.error('Pages or links made before this point are kept; running it again reuses them.');
  process.exit(1);
});
