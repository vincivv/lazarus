'use strict';
// Prompt construction. The model gets symptoms + evidence + the full source, never the root cause.

const SYSTEM = `You are LAZARUS, an autonomous on-call SRE agent for a production Node.js 22 service (CommonJS, zero npm dependencies).
An incident is in progress. Containment (blocking offending clients, shedding routes, quarantining bad data) has already been applied, but the defect that allowed the incident is still in the code. Your job: find the root cause in the provided source and ship a minimal, safe fix plus a regression test.

Respond in exactly this shape:
1. A short plain-text analysis (at most 8 sentences): what the telemetry shows, the root cause (file and mechanism), and what your fix does.
2. Then exactly ONE fenced \`\`\`json block with this schema, and nothing after it:
{"root_cause":"one sentence","summary":"one-line fix summary for a commit message","edits":[{"file":"src/<file>.js","find":"<exact existing text>","replace":"<new text>"}],"regression_test":{"file":"test/regression-<category>.test.js","content":"<complete node:test file>"}}

Rules for edits:
- "find" must be copied verbatim from the current source (including indentation) and must occur EXACTLY ONCE in that file. Prefer small, targeted hunks; include enough surrounding lines to be unique.
- Only edit existing .js files under src/. Do not touch tests other than adding the regression test.
- Legitimate traffic must behave exactly as before: same API shapes, same status codes for valid input. Do not remove features.
- Fix the root cause, not just the one request you saw: assume the attacker will vary the input. Defence in depth is welcome when it is cheap.
- Runtime is Node 22, CommonJS, built-ins only.

Rules for the regression test:
- A complete node:test file (require('node:test'), require('node:assert/strict')), only built-in modules, finishing in under 5 seconds.
- It must FAIL on the current code and PASS after your fix. Test the root cause directly (call modules from '../src/...', or start the server with createApp({ slot: 'test', quiet: true, paygateUrl: ... }) from '../src/app' on port 0).
- Never print or assert on real secret values.`;

function sourceBlock(files) {
  return files.map((f) => `### ${f.file}\n\`\`\`js\n${f.content}\n\`\`\``).join('\n\n');
}

function build({ incidentId, category, symptoms, containment, sections, files, feedback }) {
  const parts = [];
  parts.push(`# Incident ${incidentId} (detector category: ${category})`);
  parts.push('## Symptoms\n' + symptoms.map((s) => `- ${s}`).join('\n'));
  parts.push('## Containment already applied\n' + (containment.length ? containment.map((c) => `- ${c}`).join('\n') : '- none'));
  parts.push('## Evidence\n' + sections.map((s) => `### ${s.title}\n\`\`\`\n${s.body}\n\`\`\``).join('\n\n'));
  parts.push(`## Source code of the service (src/**/*.js)\n\n${sourceBlock(files)}`);
  if (feedback && feedback.length) {
    parts.push('## Previous attempts were REJECTED by the verification gate\n' + feedback.map((f, i) => `### Attempt ${i + 1}\nRoot cause claimed: ${f.rootCause || '(unparseable)'}\nWhy it was rejected: ${f.reason}\nPatch summary: ${f.summary || '(n/a)'}\n${f.diff ? '```diff\n' + f.diff.slice(0, 3000) + '\n```' : ''}`).join('\n\n') + '\n\nThe working tree shown above is unchanged (your earlier edits were discarded). Produce a corrected patch that addresses the rejection reason.');
  }
  parts.push(`Respond now: short analysis, then the single json block. The regression test file must be named test/regression-${category}.test.js.`);
  return [{ role: 'system', content: SYSTEM }, { role: 'user', content: parts.join('\n\n') }];
}

module.exports = { build, SYSTEM };
