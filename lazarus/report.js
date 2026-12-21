'use strict';
// Postmortem generation (templated from measured data; no extra LLM call, so it can never fail).

const sec = (ms) => (ms == null ? 'n/a' : (ms / 1000).toFixed(1) + ' s');
const pad = (n) => String(n).padStart(6, ' ');

function build(inc) {
  const t = inc.timings || {};
  const last = inc.attempts[inc.attempts.length - 1] || {};
  const llmRows = inc.llm.map((l) => `| ${l.attempt} | ${l.mode} | \`${l.modelServed}\` | ${l.tokensIn.toLocaleString('en-US')} | ${l.tokensOut.toLocaleString('en-US')} | ${(l.ms / 1000).toFixed(1)} s | ${l.tps} |`).join('\n');
  const timeline = inc.timeline.map((e) => `- \`+${pad(e.tMs)} ms\` **${e.label}** — ${e.text}`).join('\n');
  const attempts = inc.attempts.map((a) => {
    const checks = (a.gate && a.gate.checks || []).map((c) => `  - ${c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL'} \`${c.check}\` — ${c.detail}`).join('\n');
    return `#### Attempt ${a.n} — ${a.passed ? 'accepted' : 'rejected'}\n${a.summary ? `*${a.summary}*\n\n` : ''}${checks || '  - (patch did not reach the gate: ' + (a.reason || 'n/a') + ')'}\n${a.passed ? '' : `\nRejection reason: ${a.reason}\n`}`;
  }).join('\n\n');
  const diffs = (last.files || []).map((f) => '```diff\n' + f.diff + '\n```').join('\n\n');
  const contain = inc.containment.map((c) => `- **${c.action}** \`${c.target}\` — ${c.detail}`).join('\n') || '- none';
  return `# Postmortem ${inc.id}: ${inc.title}

| | |
|---|---|
| Status | **${inc.status.toUpperCase()}** |
| Category | ${inc.category} (${inc.severity}) |
| Detected | ${new Date(inc.detectedAt).toISOString()} |
| Time to detect | ${sec(inc.ttdMs)} |
| Time to resolve (MTTR) | **${sec(t.totalMs)}** |
| Fix | ${inc.commit ? `\`${inc.commit.sha}\` ${inc.commit.message}` : 'n/a'} |
| Attempts | ${inc.attempts.length} |

## Root cause
${inc.rootCause || 'n/a'}

## Impact (measured at the front door)
- Failed requests (5xx/timeouts): **${inc.impact ? inc.impact.failedRequests : 'n/a'}**
- Attacker requests blocked: **${inc.impact ? inc.impact.blockedRequests : 'n/a'}**
- Orders affected / quarantined: **${inc.impact ? inc.impact.ordersAffected : 'n/a'}**
- Secrets rotated: **${inc.impact ? inc.impact.secretsRotated : 'n/a'}**

## Detection signals
${inc.signals.map((s) => `- ${s.label}: **${s.value}${s.unit ? ' ' + s.unit : ''}**`).join('\n')}

## Containment (before any model call)
${contain}

## Timeline
${timeline}

## Phase timings
| detect | contain | diagnose | patch | verify | deploy | total |
|---|---|---|---|---|---|---|
| ${sec(t.detectMs)} | ${sec(t.containMs)} | ${sec(t.diagnoseMs)} | ${sec(t.patchMs)} | ${sec(t.verifyMs)} | ${sec(t.deployMs)} | **${sec(t.totalMs)}** |

## Verification
${attempts}

## Patch
${diffs || '(none)'}

${last.test ? `## Regression test \`${last.test.file}\`\n\`\`\`js\n${last.test.content}\`\`\`\n` : ''}
## Models
| attempt | mode | model served | tokens in | tokens out | time | tok/s |
|---|---|---|---|---|---|---|
${llmRows}

## Follow-ups
- Keep the regression test in CI; add the captured exploit corpus to the pre-deploy gate.
- ${inc.category === 'security' ? 'Confirm the rotated secret has propagated to all consumers; review access logs for the window before detection.' : inc.category === 'data' ? 'Reconcile quarantined orders against the payment provider ledger and notify affected customers.' : 'Review capacity and alert thresholds for this failure mode.'}

*Generated automatically by Lazarus (${inc.mode} brain).*
`;
}

module.exports = { build };
