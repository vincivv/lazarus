# Nexus tasks (run these through `nexus claude` so the usage is real)

The hackathon requires **verified Nexus usage during build week** (Analytics → Usage + Savings screenshots).
The core of Lazarus was scaffolded in a regular Claude Code session; the tasks below are real, useful work on
this repo. Run them in a Claude Code session connected to Nexus (model: **Nexus Auto**), commit each result, and
mention the specific task in your submission's "how I used Nexus" note.

## Setup (≈5 min)
1. Sign in at https://nexus.fireworks.ai, install the Nexus CLI or Desktop ([quickstart](https://docs.fireworks.ai/nexus/quickstart)).
2. In this repo: `nexus claude on` (or `nexus claude`), then start Claude Code and pick **Nexus Auto**.
3. Put a Fireworks API key in `.env` (`FIREWORKS_API_KEY=...`) so Lazarus' healer can call Nexus Auto live.

## Tasks (pick 2–3, each ≈10–20 min)
1. **Add a 5th incident: credential stuffing.** New attack in `lazarus/attacks.js`, a `security` detector rule for
   failed-login bursts, a `/api/login` route in `target/src/` without rate limiting, a verifier in `lazarus/gate.js`,
   and a recorded fixture in `lazarus/recorded/`. Keep `npm test` and `npm run selftest` green.
2. **Harden the patch applier.** Add property-style tests for `lazarus/patch.js` (ambiguous `find`, path escape,
   overlapping edits, CRLF files) and fix whatever they uncover.
3. **Write the postmortem exporter.** `GET /api/report/:id?format=pdf|md` plus a "Copy as Slack message" button in the UI.
4. **Review pass.** Ask Nexus Auto to review the whole repo for race conditions in the blue/green promotion and
   rollback logic (`lazarus/supervisor.js`, `lazarus/healer.js`) and fix what is real.

Then take the two required screenshots (Analytics → Usage with dates/tokens/models for build week, Savings for the
last 7 days) with your Nexus Account ID visible, hiding API keys, email and billing.
