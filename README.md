# Cairn: the trail your ex-engineers leave behind

A Rovo agent for Jira that keeps the reasoning of an engineer who is leaving, with a human making every decision that matters. Built on Atlassian Forge for Codegeist 2026.

## What it does

- **Knowledge map.** After a logged justification (who approved it, why, and when it expires), Cairn reads a person's published Jira work. It maps their decisions, the reasons behind them, gotchas and unfinished work. Every line links to its ticket. Confluence pages, pull requests and docs linked from a ticket are cited by title next to it.
- **Exit interview.** Before leaving, the engineer is interviewed one question at a time. An answer is saved only when that engineer says yes, from their own account.
- **Unprompted warning.** When a new ticket looks related to a past decision, Cairn comments on it by itself, cites the original ticket, and a human accepts or overrides the warning.
- **Check my approach.** A newcomer describes a plan. Cairn points out conflicts and suggests safer steps. The human accepts or overrides, an override needs a reason, and that reason is saved for the next person.
- **Handover risks.** Orphaned tickets, areas where only one person ever worked, and handover tickets that are created only after confirmation.
- **Privacy.** Tickets labelled hr, confidential, personal or private are skipped, as are personal comments and, in background reads, tickets with issue security. A "forget this person" action is included. Cairn answers "I don't know" instead of guessing.

## How it's built

- `manifest.yml`: a `rovo:agent`, eight Rovo actions, and a Jira trigger on `avi:jira:created:issue`.
- `src/index.js`: the action handlers and the trigger. Uses Jira REST through `@forge/api`, and Forge KVS for consent records, approved interview notes and decisions.
- `prompts/prompt.md`: the agent's instructions.
- `seed/`: scripts that create the fictional "Lumen Pay" demo project (`seed.js`, `start.js`) and the linked Confluence pages (`add-links.js`).

No external servers and no egress (Runs on Atlassian).

## Run it yourself

Needs Node 22 or 24, the Forge CLI (`npm install -g @forge/cli`), a logged-in Forge account, and a Jira Cloud site with Rovo. Free developer sites have no Rovo, so use `forge site provision`.

```
npm install
forge register          # adds your own app: block to manifest.yml
forge deploy -e development
forge install --demo-site -p Jira -e development
```

Then go to Rovo Chat > Browse agents and enable **Cairn**. To load the demo data, create a company-managed Jira project with the key `PAY`, then run `node seed/start.js` and, optionally, `node seed/add-links.js`. The scripts ask for an email and API token, and the token is never stored.

All people, companies and events in the demo data are fictional.
