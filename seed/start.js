// Asks for the logins (tokens stay hidden and are never saved), checks that
// everything is ready, then runs seed.js. Run:  node seed/start.js
// With only your own login (no second account):  node seed/start.js --solo
const readline = require('readline');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_SITE = process.env.SITE || 'https://one-atlas-p0k3q.atlassian.net';
let SITE = DEFAULT_SITE;
const PROJECT = 'PAY';
const SOLO = process.argv.includes('--solo');
let hidden = false;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
const write = rl._writeToOutput && rl._writeToOutput.bind(rl);
rl._writeToOutput = (s) => { if (!hidden) write(s); };
const lines = rl[Symbol.asyncIterator]();
async function ask(q, secret, fallback = '') {
  process.stdout.write(q);
  hidden = secret;
  const { value, done } = await lines.next();
  hidden = false;
  if (secret) process.stdout.write('\n');
  if (!done && !value.trim() && fallback) return fallback;
  if (done || !value.trim()) throw new Error('Nothing was typed. Run the command again.');
  return value.trim();
}

async function get(email, token, p, who) {
  const res = await fetch(SITE + p, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64'), Accept: 'application/json' },
  });
  if (res.status === 401) throw new Error(`${who}: the email or token was not accepted.`);
  if (!res.ok) {
    const e = new Error(`${who}: Jira answered ${res.status} for ${p.split('?')[0]}.`);
    e.status = res.status;
    throw e;
  }
  return res.json();
}

async function main() {
  console.log(`Demo data for project ${PROJECT}. Tokens stay invisible when you paste them.\n`);
  SITE = (await ask(`Site address (press Enter for ${DEFAULT_SITE}): `, false, DEFAULT_SITE)).replace(/\/+$/, '');
  if (SITE !== DEFAULT_SITE) {
    if (!/^https?:\/\//i.test(SITE)) SITE = `https://${SITE}`;
    // The token goes to this address, so only real Jira Cloud sites are allowed.
    if (!/^https:\/\/[a-z0-9-]+\.atlassian\.net$/i.test(SITE)) throw new Error('The site address should look like https://yoursite.atlassian.net.');
  }
  const MY_EMAIL = await ask('Your email: ', false);
  const MY_TOKEN = await ask('Your token (paste, then Enter): ', true);
  const PRIYA_EMAIL = SOLO ? '' : await ask("Leaving engineer's email: ", false);
  const PRIYA_TOKEN = SOLO ? '' : await ask("Leaving engineer's token (paste, then Enter): ", true);
  rl.close();

  console.log('\nChecking...');
  const me = await get(MY_EMAIL, MY_TOKEN, '/rest/api/2/myself', 'You');
  const priya = SOLO ? null : await get(PRIYA_EMAIL, PRIYA_TOKEN, '/rest/api/2/myself', 'Leaving engineer');
  if (priya && me.accountId === priya.accountId) throw new Error('Both logins are the same account.');
  if (priya) console.log(`Leaving engineer: ${priya.displayName}. Use exactly this name when you talk to Cairn.`);
  const logins = [['You', MY_EMAIL, MY_TOKEN]];
  if (!SOLO) logins.push(['Leaving engineer', PRIYA_EMAIL, PRIYA_TOKEN]);
  for (const [who, email, token] of logins) {
    let project;
    try { project = await get(email, token, `/rest/api/2/project/${PROJECT}`, who); } catch (e) {
      if (e.status === 404) throw new Error(`${who}: cannot see a project with key ${PROJECT}.`);
      throw e;
    }
    if (project.simplified) throw new Error(`${PROJECT} is a team-managed project. It needs to be company-managed.`);
    if (!(project.issueTypes || []).some((t) => t.name === 'Task')) throw new Error(`${PROJECT} has no "Task" work type.`);
    const need = 'CREATE_ISSUES,ADD_COMMENTS,ASSIGNABLE_USER' + (who === 'You' ? ',ADMINISTER_PROJECTS,ASSIGN_ISSUES,TRANSITION_ISSUES' : '');
    const { permissions } = await get(email, token, `/rest/api/2/mypermissions?projectKey=${PROJECT}&permissions=${need}`, who);
    const missing = need.split(',').filter((p) => !permissions[p] || !permissions[p].havePermission);
    if (missing.length) throw new Error(`${who}: missing permission in ${PROJECT}: ${missing.join(', ')}.`);
  }
  const found = await get(MY_EMAIL, MY_TOKEN, `/rest/api/2/search/jql?jql=${encodeURIComponent(`project = "${PROJECT}"`)}&maxResults=1&fields=summary`, 'You');
  if ((found.issues || []).length) throw new Error(`${PROJECT} already has tickets. Stopping so nothing is added twice.`);

  let teammate = null;
  if (SOLO) {
    // Only Atlassian's own sample characters, never a real person on the site.
    const users = await get(MY_EMAIL, MY_TOKEN, `/rest/api/2/user/assignable/search?project=${PROJECT}&maxResults=200`, 'You');
    const samples = ['Emma Paris', 'Kevin Campbell', 'Mitch Davis', 'Alana Grant'];
    teammate = users.find((u) => u.accountId !== me.accountId && samples.includes(u.displayName)) || null;
    console.log(teammate ? `Teammate in the story: ${teammate.displayName} (sample user).` : 'No sample teammate found; those tickets stay unassigned.');
  }

  console.log('All good. Creating the demo tickets...\n');
  const r = spawnSync(process.execPath, [path.join(__dirname, 'seed.js')], {
    stdio: 'inherit',
    env: { ...process.env, SITE, PROJECT, MY_EMAIL, MY_TOKEN, PRIYA_EMAIL, PRIYA_TOKEN, SOLO: SOLO ? '1' : '', TEAMMATE_ID: teammate ? teammate.accountId : '' },
  });
  process.exitCode = r.status === null ? 1 : r.status;
}

main().catch((e) => {
  rl.close();
  console.error(`\nStopped: ${e.message}\nNo tickets were created.`);
  process.exitCode = 1;
});
