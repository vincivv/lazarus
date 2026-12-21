# LAZARUS — build spec (contract between all parts)

**One-liner:** An autonomous on-call engineer. A live production-style app gets hit by a *realistic* incident
(ReDoS, cache-poisoning flood, silent upstream schema change, path-traversal exfiltration). Lazarus detects it
from telemetry alone, contains it, diagnoses the root cause with an LLM (Fireworks **Nexus Auto**), writes a patch +
regression test, proves the patch in a shadow slot (tests, exploit replay, live-traffic differential), promotes it
blue/green with zero downtime, watches it, rolls back if it regresses, commits the fix to git and writes a postmortem.
Everything is shown live in a "war room" UI embedded in the landing page.

Stack: **Node 22, zero npm dependencies** (built-ins only: http, child_process, fs, node:test, perf_hooks, crypto).
Frontend: vanilla HTML/CSS/JS + canvas, no build step. Must run with `node lazarus/index.js` only.

## Repo layout (file ownership — do NOT edit files owned by another agent)
```
target/            (Agent A)  "Northwind Checkout" — the app being protected + its tests
lazarus/           (Agent B)  control plane: supervisor, proxy, detector, healer, gate, attacks, api
lazarus/recorded/  (Agent B)  recorded LLM responses for offline mode
web/               (Agent C)  landing page + war room UI (static), web/mock-server.js for dev
runtime/           (gitignored, created at boot by B)  slots, candidates, repo
SPEC.md README.md  (lead)
```
Agents do NOT run `git commit`/`git push` (lead does). Do not run `npm install`.

## Ports
| port | what |
|---|---|
| 7000 | Lazarus API + static `web/` (landing page + war room) + SSE |
| 7001 | **Front door** reverse proxy ("production traffic"). The shop UI is shown in an iframe at http://localhost:7001/ |
| 7101 / 7102 | blue / green slots running the target app |
| 7199 | shadow/candidate (when the inactive slot port is used instead, it is the candidate) |
| 7300 | mock upstream "PayGate" payments provider |

## 1. Target app — Agent A — `target/`
Realistic small e-commerce service "Northwind Checkout". Must look/feel like a real service, ~500–700 lines of JS in
`target/src/` (the LLM healer is given ALL of `target/src/**/*.js`, so keep it compact, readable, commented like real
code — NEVER comment about the vulnerabilities, never name things `vulnerable`/`bug`/`unsafe`).

Run: `PORT=7101 SLOT=blue PAYGATE_URL=http://127.0.0.1:7300 node target/src/server.js` (cwd-independent; resolves paths
from `__dirname`). `src/app.js` exports `createApp(config) -> http.Server` (not listening) so tests can use port 0.
`src/server.js` just reads env and listens. Structured JSON logs to stdout, one object per line.

Files: `src/server.js src/app.js src/log.js src/metrics.js src/catalog.js src/search.js src/checkout.js src/receipts.js`,
`public/{index.html,app.js,styles.css}` (storefront UI — gorgeous, modern, "Northwind" brand, product grid with emoji or
CSS art (no external assets/CDN), live search box, cart drawer, checkout form, order receipt view showing the total),
`data/receipts/receipt-1001.txt …` (~20 files), `.env` (contains `NW_SESSION_SECRET=nw_live_sk_c4n4ry_…` + a few more
fake-looking vars; it is a honeytoken), `package.json` (`{"type":"commonjs"}` only), `test/*.test.js`.

Endpoints: `GET /healthz` → `{ok:true,slot,uptimeS}`; `GET /_metrics` → JSON
`{t,slot,rssMB,heapUsedMB,eventLoopLagMs,inflight,rps,p50,p95,errRate,cacheSize,ordersTotal}` (rolling 10 s windows,
event-loop lag via `perf_hooks.monitorEventLoopDelay` p99, reset each read-window);
`GET /api/products?q=&category=`; `GET /api/products/:id`; `POST /api/checkout` body
`{email, items:[{id,qty}], card:{last4,token}}` → `{orderId,total,currency,status}`; `GET /api/orders/:id`;
`GET /api/receipt?file=receipt-1001.txt` → text/plain; static files from `public/` at `/` (static serving itself must be safe).

Logs (every line has `ts`(ISO), `lvl`, `evt`, `slot`):
- `req`: `{method,path,query,status,ms,client,bytes}` (client = `x-forwarded-for` first value or socket address; query = raw query string)
- `search`: `{q,cacheKey,cacheHit,cacheSize,results,ms}`
- `charge`: `{orderId,cartCents,chargedCents,upstreamStatus,upstreamBody,ms}` (`upstreamBody` = first 400 chars of raw upstream response; `chargedCents` is whatever the code parsed, may be null/NaN)
- `order`: `{orderId,cartCents,totalCents,status}` (totalCents = value stored/returned)
- `receipt`: `{file,resolved,status,bytes,client}` (`resolved` = absolute path actually opened)
- `error`: `{where,message}`

### Baseline weaknesses (must exist, must look like ordinary code a tired dev would write, must NOT be covered by tests)
1. **ReDoS** (`search.js`): search term validated by a nested-quantifier regex, e.g. `/^([a-z0-9]+[ \-_]?)+$/i`, invalid → 400.
   Input `'a'.repeat(N)+'!'` blocks the event loop; calibrate so N≈27–30 blocks ~1.5–4 s per request on a laptop. Normal
   queries (`"red shoes"`, `"usb-c cable"`) must pass. Fix must be: linear-time regex / length cap + rewrite. Both required to stay safe.
2. **Cache flood** (`search.js`): in-process results cache keyed by the **full request URL** (all params, incl. junk like
   `utm_session=<uuid>`), each entry stores a large pre-rendered payload (~30–60 KB: e.g. results + pre-rendered HTML string),
   no size bound, no TTL. 2–3k unique URLs ⇒ >100 MB heap growth. `cacheSize` exposed in metrics.
3. **Silent schema drift** (`checkout.js`): calls PayGate `POST {PAYGATE_URL}/v1/charges {amount_cents,currency,email}`; reads
   `res.amount_cents`. PayGate v1 returns `{"id","status":"succeeded","amount_cents":4999,"currency":"usd"}`; after the
   (simulated) provider upgrade it returns `{"id","status":"succeeded","api_version":"2026-12-01","charge":{"amount":{"value":4999,"currency":"USD"}}}`.
   Old code ⇒ `chargedCents` undefined ⇒ order stored/returned with `total: null`/NaN while HTTP stays **200**. Real fix = tolerant reader
   (support both shapes) and fail the order loudly if neither parses. Order total must otherwise be computed from the cart server-side.
4. **Path traversal** (`receipts.js`): `path.join(RECEIPTS_DIR, req.file)` with no containment check, reads the file and returns it.
   `GET /api/receipt?file=../../.env` leaks `.env`. Normal receipt requests work. Fix = resolve + verify prefix + reject (400/404).

### Tests (`node --test target/test/`, <5 s, must all PASS on the baseline)
Cover: catalog/search happy paths, cart pricing, checkout against an in-process mock PayGate returning **v1**, receipt happy
path + missing file 404, metrics shape, 404 handling. Tests locate everything relative to `__dirname` (they run inside copies of
the app in other directories). Use `createApp` with port 0. They must NOT cover the 4 weaknesses.

## 2. Control plane — Agent B — `lazarus/`
`node lazarus/index.js` boots everything: API+static on :7000, front-door proxy :7001, PayGate mock :7300, baseline customer
traffic generator, supervisor (blue/green slots from a pristine copy of `target/` into `runtime/`), detector, healer.
Env (loaded from `.env` by a tiny loader in `lazarus/config.js`, no dotenv): `FIREWORKS_API_KEY`, `LLM_BASE_URL`
(default `https://api.fireworks.ai/inference/v1`), `LLM_MODEL` (default `auto` = Nexus Auto), `LLM_MODEL_ESCALATE` (default same),
`LAZARUS_MODE` (`live` if key present else `recorded`). `POST /api/mode` can switch at runtime.

Required behaviour:
- **Supervisor**: `runtime/repo/` = git repo with working tree = copy of `target/` (initial commit "Northwind Checkout v1.0.0").
  Slots `runtime/slots/blue|green` = copies of the repo tree. Spawn node child processes, capture stdout JSON logs (feed detector),
  restart on crash with backoff (a crash itself is a signal). Blue/green: proxy `activeUpstream` flips atomically.
- **Proxy (:7001)**: reverse proxy with keep-alive agent, trusts `X-Forwarded-For` (demo), records per-request `{client,method,url,status,ms}`,
  keeps a ring buffer of last ~400 requests with bodies ≤2 KB (benign samples for the differential gate, suspicious ones as evidence),
  supports a **blocklist** (`403` with a short JSON for blocked clients; also per-client rate limiting as a containment action),
  and **load-shedding of a route** as containment. Upstream timeout 5 s → 504. Must never crash on bad requests.
- **Traffic**: realistic customer traffic ~12–20 req/s (browse, search with normal terms, product detail, occasional checkout, receipt views),
  with client IPs from `198.51.100.0/24`; attackers use `203.0.113.x`.
- **Attacks** (`attacks.js`), each `{id,name,blurb,severity,start(),stop()}` and self-terminating (≤ ~25 s unless stopped; also stops when
  its client is blocked? No — they keep hammering, blocking is what saves the app):
  `redos` (6–10 evil searches/s from one attacker IP), `cachebomb` (~300–500 req/s unique `utm_session` param searches from 2–3 IPs),
  `schemadrift` (flips PayGate to v2 mode — *not* an attack, an upstream change; customers keep checking out), `traversal`
  (probes `../../.env`, `..%2f..%2f.env`, `/etc/passwd` variants from one IP, a few req/s). Attacks only generate traffic / flip upstream state;
  they must never tell the detector anything.
- **Detector** (telemetry only: `/_metrics` polled 1×/s from the active slot, proxy stats, parsed logs): rules →
  `latency` (event-loop lag p99 > 250 ms or p95 > 700 ms sustained 2 s, or health probe timeouts), `memory` (cacheSize or heapUsed growing
  fast / above threshold: e.g. >80 MB growth in 8 s or cacheSize>1500), `data` (an `order`/`charge` log where `chargedCents` not finite or
  `totalCents`≠`cartCents` or null), `security` (a `receipt` log whose `resolved` is outside `.../data/receipts/`, or response bytes>0 with
  canary substring seen in the proxy-recorded response for that request). Debounce, one open incident at a time, cooldown after resolve.
- **Healer pipeline** (stages emit events, see §4): `detect → contain → diagnose → patch → verify → promote → watch → resolved`.
  * *contain* (instant, before the LLM): blocklist attacker IP(s) identified from evidence / per-route shed / quarantine bad orders list
    / rotate the leaked secret (rewrite `.env` value + restart) — whatever fits the category. Emit `contain` events.
  * *diagnose+patch*: build prompt from category, symptoms, evidence (slowest requests with their raw inputs, recent log lines,
    metric series, upstream sample bodies, leaked-file probe…) and **all `target/src/**/*.js` contents**. Do NOT reveal the root cause
    or file in the prompt. Stream the completion (SSE from OpenAI-compatible `/chat/completions`, `stream:true`) and forward deltas as
    `llm.delta`; measure tokens/sec. Response format: short plain analysis, then one ```json block:
    `{"root_cause":"…","summary":"…","edits":[{"file":"src/search.js","find":"<exact old text>","replace":"<new text>"}],"regression_test":{"file":"test/regression-<id>.test.js","content":"…"}}`.
    Validate (each `find` occurs exactly once; paths inside `src/` or `test/`), apply to a **candidate copy**.
  * *verify gate* (all emit `gate.check` events): `unit_tests` (`node --test test/` in candidate), `regression_test` (new test passes on candidate;
    report whether it fails on the old code — warn, don't block, if it doesn't), `exploit_replay` (replay the captured malicious requests at the
    candidate on its own port: must finish fast / not leak / not grow heap, per category verifier), `traffic_diff` (replay ~60 sampled benign
    requests against old slot and candidate, compare status + normalized body hash, tolerate volatile fields), `health_probe`.
    Fail ⇒ feed the failure back, retry (max 3 attempts, escalate model on attempt 2+); after 3 fails ⇒ `failed` + keep containment, page a human.
  * *promote*: candidate process becomes the new slot, flip proxy (zero dropped requests), `git commit` in `runtime/repo` with message
    `fix(<category>): <summary> [lazarus incident <id>]`, keep previous slot warm.
  * *watch* (6 s): health + rerun the exploit; if error rate/latency regresses ⇒ flip back, `git revert`, emit `incident.rolled_back`.
  * *postmortem*: markdown report (timeline with ms, root cause, diff, tests, containment, models + tokens + tps, impact numbers measured by
    the proxy: requests failed, orders affected/quarantined, attacker requests blocked). One extra short LLM call is OK (or template it).
- **Recorded mode** (`lazarus/recorded/<category>.json`): pre-baked, *correct* model outputs for the 4 incidents, replayed with realistic
  pacing and streamed token deltas (clearly flagged `mode:'recorded'`, UI shows a RECORDED chip). For `redos` include a first plausible-but-insufficient
  attempt (just a length cap of 64 chars, regex untouched) that the exploit-replay gate genuinely REJECTS, then the real fix — shows the gate works.
- `POST /api/reset` restores the pristine vulnerable baseline in both slots, clears incidents/blocklist/quarantine, PayGate back to v1.
- Robustness: never throw on a bad LLM response; every child process is cleaned up on exit (SIGINT/SIGTERM); ports in use → clear error message.
- `lazarus/selftest.js`: scripted end-to-end run of all 4 incidents in recorded mode, asserting each resolves (exit code ≠ 0 otherwise). Also
  `npm run selftest:live` variant using the real LLM when a key is configured.

## 3. API (served on :7000)
`GET /` landing page (web/index.html); static `web/*`. JSON:
`GET /api/state` (= snapshot event payload) · `POST /api/attack/:id` · `POST /api/attack/:id/stop` · `POST /api/reset` ·
`POST /api/mode {"mode":"live"|"recorded"}` · `GET /api/report/:id` (markdown) · `GET /api/commits` · `GET /api/config`.
CORS open. **SSE** `GET /api/events`: each message `data: <json>\n\n`, envelope `{id,t,type,...}`; on connect: `snapshot` + replay of last ≤300 events.

## 4. Event types (SSE) — the UI ⇄ control-plane contract
- `snapshot` `{mode,model,activeSlot,health,attacks:[{id,name,blurb,severity,icon}],incident|null,incidents:[summary],commits:[{sha,message,t}],blocked:[ip],stats:{incidentsResolved,avgMttrMs}}`
- `metrics` (1 Hz) `{slot,rssMB,heapMB,lagMs,p50,p95,rps,errRate,cacheSize,ordersTotal,inflight,health:'green'|'amber'|'red',blocked:[ip]}`
- `traffic` (sampled ≤25/s) `{kind:'customer'|'attacker',method,path,status,ms,client,blocked?:bool}`
- `attack.start|attack.stop` `{id,name}`
- `incident.open` `{incidentId,category:'latency'|'memory'|'data'|'security',title,severity,detectedAt,ttdMs,signals:[{label,value,unit?}]}`
- `incident.stage` `{incidentId,stage:'detect'|'contain'|'diagnose'|'patch'|'verify'|'promote'|'watch'|'resolved',status:'running'|'done'|'failed',detail,attempt?,tMs}` (tMs = ms since incident open)
- `contain` `{incidentId,action:'block_ip'|'shed_route'|'quarantine_orders'|'rotate_secret'|'rate_limit',target,detail}`
- `llm.start` `{incidentId,attempt,model,mode:'live'|'recorded'}` · `llm.delta` `{incidentId,text}` · `llm.done` `{incidentId,attempt,modelServed,tokensIn,tokensOut,ms,tps}`
- `diagnosis` `{incidentId,rootCause,summary}` · `patch` `{incidentId,attempt,files:[{file,diff}],regressionTest:{file,content}}`
- `gate.check` `{incidentId,attempt,check:'unit_tests'|'regression_test'|'exploit_replay'|'traffic_diff'|'health_probe',status:'running'|'pass'|'fail'|'warn',detail,ms?}`
- `gate.result` `{incidentId,attempt,passed,reason}` · `deploy` `{incidentId,from,to,commit:{sha,message}}`
- `incident.resolved` `{incidentId,timings:{detectMs,containMs,diagnoseMs,patchMs,verifyMs,deployMs,totalMs},model,attempts,commit,reportId,impact:{failedRequests,blockedRequests,ordersAffected,secretsRotated}}`
- `incident.rolled_back` `{incidentId,reason}` · `incident.failed` `{incidentId,reason}` · `report` `{reportId,incidentId,markdown}` · `reset` `{}` · `mode` `{mode,model}`

## 5. UI — Agent C — `web/`
Files: `index.html`, `css/*.css`, `js/*.js`, `web/mock-server.js` (dev server on :7000 that serves `web/` and emits a *realistic scripted*
sequence of all event types above for all 4 attacks incl. a rejected first patch — so the UI can be built/tested standalone; real backend replaces it).
Landing page **IS** the demo: single page, scroll-snapped sections, **very little text, mostly visuals/animation**:
1. **Hero** — "LAZARUS" wordmark + tagline *"Production breaks. It fixes itself."* A big animated ECG heartbeat line driven by REAL telemetry (flat-lines red during an incident, revives green). Live status pill (HEALTHY / UNDER ATTACK / HEALING), MTTR counter, CTA "Enter the war room ↓".
2. **War room** (the star; full viewport, works at 1440×900 and 1920×1080) — 3-column mission-control layout: left **Red Team** launcher (4 attack cards with icon, name, severity pip, one-line blurb; Reset button; Brain switch Live/Recorded with model name) + **live shop iframe** (http://localhost:7001) with a "customer view" frame; centre **telemetry** (4 canvas sparkline charts: p95 latency, event-loop lag, heap/cache, error rate; incident markers; big health ring) + **pipeline tracker** (Detect → Contain → Diagnose → Patch → Verify → Promote → Watch with animated progress and per-stage ms) ; right **Agent trace** (streaming LLM tokens, terminal style, tok/s + model chip, attempts), **Diff viewer** (syntax-coloured, additions/deletions), **Verification gate** checklist (animated ticks/crosses, rejected-patch moment must feel dramatic), **Incident ledger** (past incidents + commits list), final **MTTR hero card** + "View postmortem" (markdown modal). A live **request ticker** shows customer vs attacker traffic with blocked requests turning red.
3. **How it works** — animated pipeline diagram (no paragraphs, icons + 3-word labels).
4. **The four incidents** — visual cards (what breaks → how Lazarus saw it → the fix), tiny looping animations.
5. **Under the hood / Nexus** — "Built with Fireworks Nexus": diagram of Nexus Auto routing + ultra-fast, measured numbers pulled live from the last incident (tokens/s, model served). Footer with GitHub link.
Design: dark mission-control aesthetic (near-black #07090d, graphite panels with subtle borders + glow), accents: heartbeat green #35f2a1, alert red #ff4d5e, amber #ffb020, cyan #4cc9f0, violet #9d7bff for AI; Inter/system sans for UI + `ui-monospace` for traces (no CDN fonts/libs — self-contained, works offline). Smooth 60 fps animation, subtle CRT/scanline + grid backdrop, glassy panels, number tweening, micro-interactions, keyboard shortcut hints (1–4 launch attacks, R reset), responsive down to 1280 px wide. Reference for taste: `/Users/vinci/Desktop/Hackathons/visual-regression-spike` and `/Users/vinci/Desktop/Hackathons/bites-the-data` (our previous winning/shipped hackathon UIs).
Must degrade gracefully: SSE disconnect banner + auto-reconnect, empty states, no console errors. Demo must be larp-ready: it should look like a real product (Datadog × PagerDuty × Linear), not a hackathon toy.
