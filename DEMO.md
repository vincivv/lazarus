# Demo + submission cheat sheet

## Before you record
```bash
cd lazarus && node lazarus/index.js     # http://localhost:7010   (add FIREWORKS_API_KEY to .env for LIVE)
```
Open the page, hit **R** (reset), press **D** (presenter checklist). With a key in `.env` it starts in live mode. Say out loud which mode you are in.

## Video script, LIVE mode (about 3 minutes, your own voice; no AI voice)
Live answers differ every run. Say what you see on screen, not a number from this page. If the model thinks for long, cut that wait in the edit and say "sped up".

| do | say |
|---|---|
| landing page | "On-call is the worst part of engineering. Lazarus is an on-call engineer that never sleeps. This is live telemetry from a demo shop running on my laptop." |
| dashboard `/war` | "The shop runs behind a proxy with simulated customers. I play the attacker. The model is live, through Fireworks Nexus." |
| press **3** (schema drift) | "The payment provider changes its API. Orders still return 200, with no total. No error anywhere. Lazarus notices the broken invariant." |
| trace streaming | "Nexus Auto gets the symptoms and the source code, not the answer. This shows which model it picked." |
| gate and promote | "I don't trust the model. Its patch must pass the unit tests, and a new test that fails on the old code. Only then does it ship, with zero downtime." |
| press **4** (path traversal) | "Now an attacker reads a secret file. Lazarus blocks them, patches the hole and rotates the secret. The secret is a fake one." |
| postmortem (**P**) | "It commits the fix and writes the postmortem." |
| Nexus page or section | **"My favorite feature about Fireworks Nexus is…"** (say what is true for you) "For example, Nexus wrote tests for my patch applier and one of them found a real bug." |
| close | "I built the first version with Claude Code, and Nexus powers the healing. Thanks for watching." |

Regex Bomb (**1**) is the riskiest one live: it took 14 to 67 seconds of model time, and one early run failed all three attempts.

**Optional rollback beat (about 40 s, swap for schema drift if you are short on time):** press **X** (red button in the presenter strip) then **2** (Cache Flood). Say: "Now I sabotage the next patch. It passes every gate, then regresses in production. Watch the watch stage: auto-rollback, git revert, retry." The UI labels it an injected demo fault; say so out loud.

## Submission fields
- **Project name:** Lazarus
- **180-char description (173):** `On-call engineers: Lazarus spots live attacks from telemetry, contains them, has Nexus Auto patch the code, proves the fix in a shadow slot, and ships it with zero downtime.`
- **Repo:** https://github.com/vincivv/lazarus
- **Track:** Indie. Model category: Nexus Auto. The runs so far were served by open models (glm-5p3, deepseek-v4p1-flash).
- **Nexus usage note:** write the *specific* task you ran through Nexus (see `NEXUS_TASKS.md`) and which models Nexus Auto picked. Do not claim usage you did not do.
- **Proof screenshots:** Analytics → Usage (dates, total tokens, model names for build week) and Savings (last 7 days), Nexus Account ID visible; hide API keys, email, billing.
- **Disclose AI assistance:** the rules require it. Suggested line: "Built with AI coding agents (Claude Code, and Nexus Auto for the live patches and the patcher tests); I can explain every part."
