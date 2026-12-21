# Demo + submission cheat sheet

## Before you record
```bash
cd lazarus && node lazarus/index.js     # http://localhost:7010   (add FIREWORKS_API_KEY to .env for LIVE)
```
Open the page, hit **R** (reset), press **D** (presenter checklist). Use the Brain switch: **Live** if you have a key. Say out loud which mode you are in.

## 4-minute video script (your own voice; no AI voice)
| time | do | say |
|---|---|---|
| 0:00 | hero, heartbeat line | "On-call is the worst part of engineering. Lazarus is an on-call engineer that never sleeps. The heartbeat is real telemetry from a live shop." |
| 0:25 | scroll to the war room, point at the shop iframe + charts | "This is a real service behind a proxy, with real customer traffic. On the left is a red team." |
| 0:45 | press **1** (Regex Bomb) | "Not a crash button. One crafted search string freezes the event loop. Watch: p95 explodes, customers see spinners." |
| 1:00 | pipeline lights up | "Detected from telemetry alone. Contained first — the attacker IP is blocked before the model answers." |
| 1:15 | agent trace streaming | "Nexus Auto gets symptoms, evidence and the source. Not the root cause. It streams its analysis; this chip shows the model that served it and tokens per second." |
| 1:40 | gate, first attempt fails | "Its first patch only caps the length. The gate replays the exploit and **rejects** it. The model is not trusted." |
| 2:00 | second attempt passes, promote | "Second attempt, linear-time regex. Tests, regression test, exploit replay, replay of real traffic old-vs-new. Promoted blue/green, zero downtime." |
| 2:20 | MTTR card, postmortem | "Fixed in under 20 seconds, committed to git, postmortem written." |
| 2:35 | press **3** (schema drift) | "This one is nastier: the payment provider changes its API, orders still return 200 — with no total. No error anywhere. Lazarus catches the broken invariant and fixes the parser." (point at `$NaN` in the shop) |
| 3:10 | press **4** (traversal) | "Path traversal leaks `.env`. It blocks, patches, **and rotates the secret**." |
| 3:35 | Nexus section | **"My favorite feature about Fireworks Nexus is…"** (pick one that is true for you, e.g. Nexus Auto sending cheap steps to fast open models and only hard ones to Claude) "…for example, while building Lazarus I [specific example from your usage]." |
| 3:50 | close | "Everything you saw is measured. Zero dependencies. Repo link below." |

**Optional rollback beat (about 40 s, swap for schema drift if you are short on time):** press **X** (red button in the presenter strip) then **2** (Cache Flood). Say: "Now I sabotage the next patch. It passes every gate, then regresses in production. Watch the watch stage: auto-rollback, git revert, retry." The UI labels it an injected demo fault; say so out loud.

## Submission fields
- **Project name:** Lazarus
- **180-char description (173):** `On-call engineers: Lazarus spots live attacks from telemetry, contains them, has Nexus Auto patch the code, proves the fix in a shadow slot, and ships it with zero downtime.`
- **Repo:** https://github.com/vincivv/lazarus
- **Track:** Indie. Model category: **Open + closed** (hard fixes can go to Claude).
- **Nexus usage note:** write the *specific* task you ran through Nexus (see `NEXUS_TASKS.md`) and which models Nexus Auto picked. Do not claim usage you did not do.
- **Proof screenshots:** Analytics → Usage (dates, total tokens, model names for build week) and Savings (last 7 days), Nexus Account ID visible; hide API keys, email, billing.
- **Disclose AI assistance:** the rules require it. Suggested line: "Built with AI coding agents (Claude Code, and Nexus Auto for the tasks listed in NEXUS_TASKS.md); I can explain every part."
