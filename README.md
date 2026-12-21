# LAZARUS

**Production breaks. It fixes itself.**
An autonomous on-call engineer. A live shop is hit by real attack patterns; Lazarus detects the incident from telemetry alone, contains it in seconds, has an LLM (Fireworks **Nexus Auto**) diagnose and patch the code, proves the patch in a shadow slot, ships it blue/green with zero downtime, watches it, rolls back if it regresses, and writes the postmortem.

> Built for the Fireworks Ultra-fast Buildathon (Indie track). Zero npm dependencies. Node 22.

## Run it (60 seconds)

```bash
git clone https://github.com/vincivv/lazarus && cd lazarus
cp .env.example .env        # optional: add FIREWORKS_API_KEY for LIVE mode
node lazarus/index.js       # war room → http://localhost:7010
```

No key? It runs in **RECORDED** mode (pre-recorded model outputs, clearly labelled in the UI). With a key it runs **LIVE** against Nexus Auto (`model: "auto"` on the Fireworks OpenAI-compatible endpoint).
Port 7000 is avoided on purpose: macOS AirPlay Receiver owns it.

Share it from a laptop: `cloudflared tunnel --url http://localhost:7001` (shop) then `LAZARUS_SHOP_URL=<that url>/ node lazarus/index.js` and `cloudflared tunnel --url http://localhost:7010` (war room).

Checks: `npm test` (15 app tests) · `npm run selftest` (all 4 incidents + reset + rollback, end to end).

## The four incidents (not "press a button, app crashes")

| Attack | What the app sees | How Lazarus notices | The fix it ships |
|---|---|---|---|
| **ReDoS** | one search request freezes the Node event loop | loop lag + p95 spike, slow-request evidence | linear-time validation + length cap |
| **Cache flood** | unique URLs bloat an unbounded cache | heap / cache-size growth rate | normalised key + bounded LRU |
| **Silent schema drift** | payment provider ships v2, orders succeed with `total: null`, HTTP 200 | invariant check on charge/order logs | tolerant reader, fail loudly on unknown shape |
| **Path traversal** | `../../.env` leaks secrets | receipt resolved outside its directory | path containment + secret rotation |

## How it works

```
 customers + attackers ─► front-door proxy :7001 ─► blue slot :7101 ◄─┐
                              │ (records traffic, blocklist, shedding) │ promote = flip pointer
                              ▼                                        │
   detector (metrics, logs, invariants) ─► incident ─► CONTAIN (before the LLM answers)
                                                         │
                  Nexus Auto ◄── symptoms + evidence + source (no root cause given)
                       │  streams analysis + edits + regression test
                       ▼
        candidate in green slot ─► GATE: unit tests · regression test · exploit replay ·
                                        live-traffic differential · health probe
                       │ pass                          │ fail → feed back, retry (escalate model)
                       ▼
        PROMOTE (zero downtime) ─► WATCH 6 s ─► ok: git commit + postmortem │ regress: auto rollback + git revert
```

Design choices that matter:
- **Telemetry only.** The detector never hears from the attack simulator.
- **Contain first.** IPs are blocked / routes shed before the model responds; MTTR for the customer is not model latency.
- **The model is not trusted.** Patches are applied by a strict patcher (unique `find`, paths confined to `src/` and `test/`) and must survive the gate: the exploit is replayed against the candidate, and ~60 sampled real requests are replayed old-vs-new to catch behaviour changes. In the ReDoS demo the first (length-cap-only) attempt is genuinely rejected by the exploit replay.
- **Rollback is real.** Selftest forces a patch that passes the gate but regresses in the watch window; Lazarus flips back, `git revert`s, retries. For live demos, press `X` (presenter strip, `D`) to inject that fault into the next patch; the UI labels it an injected demo fault.
- **Honest numbers.** Everything on screen is measured (proxy + stream timing) except the "47 min human" comparison, which is labelled as an assumption. In RECORDED mode token counts are estimates and the model name says so.

## Where Nexus fits
1. **Build time** — the repo was built with coding agents connected to Nexus; see `NEXUS_TASKS.md` for the tasks run through `nexus claude` and the usage proof.
2. **Run time** — the healer calls **Nexus Auto** (`LLM_MODEL=auto`), streams tokens into the war room, and displays the model that actually served each fix and the measured tokens/sec.

## Layout
`target/` the app being protected (Northwind Checkout + tests) · `lazarus/` control plane · `web/` landing page + war room · `SPEC.md` the contract the parts were built against.

## Limits (read these)
- The attacks are simulators running on localhost against a demo app we wrote; the weaknesses are realistic but planted.
- Live mode has been exercised against a fake OpenAI-compatible server in tests; real Nexus runs depend on your key.
- Rollback and the gate are tested; detector thresholds are tuned for this demo app's traffic profile.
