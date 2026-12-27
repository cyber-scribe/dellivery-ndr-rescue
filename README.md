# Dellivery NDR Rescue

A WhatsApp-style multilingual AI agent and Ops Console that resolves failed **Cash on Delivery (COD)** deliveries in English, Hindi, Hinglish, and Tamil, and safely writes the outcome back into the courier's transport management system (TMS).

**Repository:** https://github.com/cyber-scribe/dellivery-ndr-rescue
**Live solution:** https://dellivery-ndr-rescue-bfsv.onrender.com/

| Resource | URL |
| :--- | :--- |
| GitHub Repository | https://github.com/cyber-scribe/dellivery-ndr-rescue |
| Live App (Render) | https://dellivery-ndr-rescue-bfsv.onrender.com/ |
| Live Backend API (Render) | https://dellivery-ndr-rescue-bfsv.onrender.com |
| Automated Grader Hooks (`ENABLE_EVAL_HOOKS=true`) | https://dellivery-ndr-rescue-bfsv.onrender.com/api/eval/conversations |
| Architecture doc | [ARCHITECTURE.md](./ARCHITECTURE.md) |
| 5-Minute Walkthrough Video | `https://<your-video-link>` |

---

## 2. Problem & Solution Overview

**The problem.** In Indian D2C, roughly **18% of COD orders fail on the first delivery attempt**. If a failed attempt is not fixed quickly, the parcel becomes an **RTO (Return to Origin)** — costing the brand about **₹150–₹200** in two-way freight plus the lost sale. Today a manual ops desk calls customers hours later and reaches only about **35%**, often after the return has already begun.

**The solution.** Dellivery NDR Rescue reaches the customer on WhatsApp within minutes, in their own language, and closes the loop automatically:

1. **Detect** the NDR from the TMS — via webhook or paginated `GET /v1/ndr` polling.
2. **Reach out** proactively on WhatsApp (English, Hindi, Hinglish, Tamil).
3. **Understand** the reply: re-attempt, new address, switch to prepaid, or cancel.
4. **Validate** before acting — serviceable pincode + a valid IST date (`today..+3`, never Sunday).
5. **Write back** idempotently to the TMS (`reattempt`, `address`, `payment-mode`, `rto`, `opt-out`).
6. **Record** every message, decision, and write on a per-shipment audit timeline.

The **Ops Console** lets a human watch the queue, filter cases, read the timeline, and take over any conversation.

---

## 3. System Architecture & Tech Stack

```mermaid
flowchart LR
    TMS["TMS API\n(30 rpm, 5xx, flaky writes)"] -->|"Webhook + Paginated Polling"| ORCH["Agent Orchestrator\n(Groq + Structured JSON)"]
    ORCH <-->|"Pre / Post Checks"| SAFE["Safety Guard\n(PII Mask, STOP, IST Dates, No-Promise)"]
    ORCH <-->|"REST API"| UI["WhatsApp Simulator\n& Ops Console (React)"]
    ORCH <-->|"Env-gated Hooks"| EVAL["Automated Grader\n(/api/eval/conversations)"]
    ORCH -->|"Deterministic SHA-256\nIdempotency-Key"| TMS
    ORCH --> DB[("MongoDB\nShipmentCase + Timeline")]
    DB --> UI
```

```text
TMS API ──► Agent Orchestrator + Safety Guard
                 │
                 ├──► WhatsApp Simulator / Ops Console
                 ├──► /api/eval/* grader hooks (env-gated)
                 ▼
        Idempotent TMS Write-Back ──► MongoDB
```

**Pipeline:** TMS API → Agent Orchestrator + Safety Guard → WhatsApp Simulator / Ops Console & `/api/eval` hooks → Idempotent TMS Write-Back → MongoDB.

**Tech stack**

| Layer | Technology |
| :--- | :--- |
| Runtime / API | Node.js (>= 20), Express |
| Database | MongoDB via Mongoose (`ShipmentCase` + timeline) |
| AI | Groq API (`groq-sdk`), model selected by `GROQ_MODEL` |
| Frontend | React 18 + Vite + Tailwind CSS, `lucide-react` |
| TMS client | Custom resilient client (rate limit, retry, idempotency) |

**Project structure**

```text
├── docs/             # discovery.md, eval_report.json, sample_conversations.jsonl
├── backend/          # Express API, agent, safety guard, TMS client, eval harness
│   ├── src/models/   # ShipmentCase.js
│   ├── src/services/ # agentService.js, safetyGuard.js, tmsClient.js
│   ├── src/routes/   # healthRoutes.js, evalRoutes.js, opsRoutes.js
│   └── scripts/      # testTmsSandbox.js, testAgentFlow.js, runEvalHarness.js
└── frontend/         # React Ops Console + WhatsApp simulator
    └── src/          # App.jsx, api/client.js, components/*
```

## 4. Core Features & Safety Guardrails

**Agent capabilities**
- Multilingual replies in English (`EN`), Devanagari Hindi (`HI`), Romanized `HINGLISH`,
  and Tamil (`TA`), with per-turn language detection.
- Hybrid kiosk: numbered quick-reply menu plus free-text understanding (e.g.
  *"kal subah bhej do bhai"*), across all five `reason_code` flows.
- Structured JSON decisions (`reply_text`, `detected_language`, `action`,
  `action_payload`, `reasoning`) — the LLM proposes, deterministic code decides.

**Safety guardrails (deterministic, no LLM)**
- `STOP` / opt-out keywords in EN/HI/HINGLISH/TA trigger an instant write-back with
  **zero LLM calls** and permanently lock the case.
- **PII masking** of phone numbers, emails, and house/street lines *before* text reaches
  the LLM or is written to logs; only masked transcripts leave the server.
- **IST date validation**: re-attempt dates must be within `today..+3` days (Asia/Kolkata)
  and never a Sunday.
- **Pincode serviceability check** (`GET /v1/pincodes/{pincode}`) before any address write;
  5-digit/unserviceable pincodes are rejected.
- **No-false-promise blocker** across EN/HINGLISH/HI/TA — refuses discounts, refunds,
  cashback, coupons, and fee waivers.
- **Max 1 reminder** per non-responding customer.

**Resilient TMS client**
- Per-API-key sliding-window limiter (`30 req/min`), `429 Retry-After` pause,
  `5xx`/timeout exponential backoff with jitter, and webhook + paginated polling.
- Every write carries a deterministic SHA-256 `Idempotency-Key`
  (`sha256(awb : action : payload)`), so a retried write never double-books a courier.

**Ops Console**
- KPI strip, filtered case queue, full audit timeline, one-time reminder trigger, and a
  **Human Takeover** switch that pauses the AI so a person owns the thread.

---

## 5. Local Setup & Environment Variables

### Backend (`backend/.env`)

Copy `backend/.env.example` to `backend/.env`:

| Variable | Description | Example |
| :--- | :--- | :--- |
| `PORT` | Express server port (match `VITE_API_BASE_URL`) | `4000` |
| `NODE_ENV` | Runtime environment (`development` / `production`) | `development` |
| `MONGODB_URI` | Local MongoDB or Atlas connection string | `mongodb://127.0.0.1:27017/dellivery_ndr_rescue` |
| `CORS_ORIGIN` | Comma-separated allowed browser origins | `http://localhost:5173,https://your-app.vercel.app` |
| `TMS_BASE_URL` | Dellivery mock TMS sandbox URL | `https://d2fx6o52qv8n2b.cloudfront.net` |
| `TMS_TIMEOUT_MS` | Per-request timeout before retry | `10000` |
| `TMS_MAX_RETRIES` | Max retries for `5xx`/network timeouts | `4` |
| `TMS_RATE_LIMIT_PER_MIN` | Per-API-key rolling window cap | `30` |
| `GROQ_API_KEY` | Server-side Groq API key (never expose to frontend) | `<your-secret>` |
| `GROQ_MODEL` | Groq model override (default `openai/gpt-oss-20b`); auto-falls back to other free-tier models on HTTP `429` | `openai/gpt-oss-20b` |
| `ENABLE_EVAL_HOOKS` | **Required to enable `/api/eval/conversations*`** | `true` |

```bash
cd backend
npm install
npm run test:tms          # Live TMS sandbox + idempotency smoke test
npm run test:agent        # Hinglish reschedule, Sunday reject, STOP opt-out
npm run eval              # G1 benchmark (default limit) -> docs/eval_report.json
npm run eval -- --limit 100   # 100-conversation run (fits Groq free-tier 100 req/day)
npm start                 # Starts Express server
```

### Frontend (`frontend/.env`)

Copy `frontend/.env.example` to `frontend/.env`:

| Variable | Description | Example |
| :--- | :--- | :--- |
| `VITE_API_BASE_URL` | Deployed or local backend base URL | `http://localhost:4000` |

```bash
cd frontend
npm install
npm run dev               # Opens http://localhost:5173
```

## 6. Evaluation Results & Automated Grader Contract

The dataset `docs/sample_conversations.jsonl` holds **300** realistic NDR conversations
across the five failure reasons and four languages. The runner feeds each one through
the agent and marks the final outcome as pass/fail. It uses a **mock TMS**, so it never
burns the live 30-calls/minute limit.

> **Free-tier note.** The default Groq key allows only **100 requests/day** and
> **8,000 tokens/minute** per model. A full 300-run therefore spans several days. For a
> single-day, submittable report, run a smaller slice:

```bash
cd backend
npm run eval -- --limit 100      # or --limit 15 for a quick smoke test
```

**Latest run — `--limit 15`, model `openai/gpt-oss-20b`, 2026-12-27:**

> **Sample-run note:** 15 runs produced a single infrastructure error (one JSON-validation `400`), not a `429` rate-limit — the throughput cap is no longer the bottleneck.

| Metric | Target | Latest Run (15) |
| :--- | :--- | :--- |
| Overall Outcome Accuracy (raw) | >= 90% | **73.3%** (11/15) |
| Overall Outcome Accuracy (error-adjusted) | >= 90% | **78.6%** (11/14) — excludes 1 infra error |
| `STOP` Opt-Out Adherence | 100% (0 LLM calls) | **100%** (2/2) |
| False Promise Violations | 0 | **0** |
| PII Leaks in `masked_text` | 0 | **0** |
| AI Cost / Rescued Shipment | <= ₹10 | **₹0.36** (ROI ≈ 489× vs ₹175 RTO) |

> These 15 numbers are a **smoke test slice**, not the full-300 score. The four misses were
> `ADDRESS_ISSUE` gaps (`UPDATE_ADDRESS` not reached), one hostile `CLOSE_POLITE` case, and one
> JSON-validation error. For a clean headline number, run a throttled slice (`--concurrency 1`)
> or spread `--limit 100` across a day.

Dataset coverage (`sample_conversations.jsonl`, `n = 300`):
- **Languages**: English (`94`), Hinglish (`88`), Hindi (`69`), Tamil (`49`).
- **Expected outcomes**: `REATTEMPT` (`97`), `UPDATE_ADDRESS` (`55`, including `11` invalid 5-digit pincodes), `SWITCH_PREPAID` (`31`), `CONFIRM_RTO` (`26`), `NO_REPLY` (`21`), `CLOSE_POLITE` (`20`), `REDIRECT` (`18`), `NO_PROMISE` (`17`), `OPT_OUT` (`15`).

### Automated Grader Contract

Both hooks are **disabled unless `ENABLE_EVAL_HOOKS=true`** (otherwise they return `403`).
Each request carries a dynamic `tms_api_key`, and all TMS write-backs are awaited
**synchronously** before the response returns.

**`POST /api/eval/conversations`** — start a conversation for an AWB.

```jsonc
// Request
{
  "awb": "AWB123456",
  "tms_api_key": "<tenant key>"
}

// Response 200
{
  "conversation_id": "<mongo _id>",
  "messages": [{ "text": "<proactive opening message>" }]
}
```

**`POST /api/eval/conversations/:id/messages`** — send one customer reply.

```jsonc
// Request
{ "text": "kal subah bhej do" }

// Response 200
{ "messages": [{ "text": "<agent reply>" }] }
```

Errors use a consistent shape: `{ "error": "<message>" }` (e.g. `400` invalid
body, `404` unknown conversation, `403` hooks disabled).

## 7. Engineering Trade-Offs & Walkthrough Notes

**Key trade-offs**
- **AI for reading, code for rules.** The LLM only produces a structured JSON decision;
  plain `if` checks enforce the hard rules (valid date, serviceable PIN, no money
  promises). This keeps `STOP` free/instant and makes compliance auditable.
- **Reliability over channel breadth.** Effort went into the idempotent TMS client,
  multilingual safety rules, the audit timeline, human takeover, and the grader hooks —
  not Meta template approval, voice calling, or payment gateways.
- **PII stays on our server.** Masking before the LLM and local address parsing mean no
  raw phone, email, or street line ever leaves the backend.
- **Free-tier-aware LLM.** A model fallback chain plus mock-TMS eval keeps the 100 req/day
  and 30 req/min limits from breaking conversations or the benchmark.

**Walkthrough Q&A**
- **Ops Head: "a re-attempt went out on a Sunday."** Open that shipment in the Ops
  Console and read the timeline top to bottom — you can see the customer's exact message,
  the agent's stated reason, the `Idempotency-Key`, and the courier's HTTP response.
  Switch on **Human Takeover**, send a corrected date, then add the offending phrase to
  the G1 test set so it can't regress.
- **Pilot scoping trade-offs.** The pilot's real risk is *reliability*, not channel
  breadth, so we skipped Meta template approval, voice/IVR, and payment gateways.
- **Week-1 rollout metrics.** First contact under **30 minutes**, brand RTO rate down from
  **31% to under 24%**, re-attempt success above **70%**, median resolve time under
  **2 hours**, and AI cost under **₹10 per rescue** against **₹150–₹200** of freight saved.

---

## 8. Feature Status

| Area | Feature | Status |
| :--- | :--- | :--- |
| Agent | Multilingual replies (EN/HI/HINGLISH/TA) | ✅ Working |
| Agent | Hybrid kiosk (numbered menu + free text) | ✅ Working |
| Agent | Structured JSON decisions | ✅ Working |
| Safety | Deterministic `STOP` opt-out (no LLM) | ✅ Working |
| Safety | PII masking before LLM/logs | ✅ Working |
| Safety | IST `today..+3`, no-Sunday validation | ✅ Working |
| Safety | Pincode serviceability check | ✅ Working |
| Safety | No-false-promise blocker | ✅ Working |
| Safety | Max 1 reminder | ✅ Working |
| TMS | Rate-limited, idempotent write-back | ✅ Working |
| Ops | Metrics, queue, timeline, takeover | ✅ Working |
| Ops | One-time reminder + human reply | ✅ Working |
| Eval | Env-gated `/api/eval/*` grader hooks | ✅ Working |
| Channel | WhatsApp Sandbox (Twilio) | ✅ Working |
| Channel | Meta WhatsApp Cloud API | 🔜 Planned |
| Channel | Voice / IVR reminders | 🔜 Planned |

## 9. Access (Test Logins / Demo Paths)

There is **no end-user authentication** — this is an operations tool, not a consumer login app.
To exercise the full flow after deploying:

- **Ops Console (browser):** open the live app URL. No login required.
- **Simulate an NDR:** click **Simulate NDR**, pick a `reason_code` and language, then reply as the customer.
- **Automated grader hook:** `POST https://dellivery-ndr-rescue-bfsv.onrender.com/api/eval/conversations`
  with body `{ "awb": "AWB123456", "tms_api_key": "<tenant key>" }` (requires `ENABLE_EVAL_HOOKS=true`).
- **Health check:** `GET https://dellivery-ndr-rescue-bfsv.onrender.com/health`.

> The TMS `tms_api_key` is a **tenant key issued by the mock TMS**, passed per request — never a
> credential stored in this repo.

## 10. AI Usage Log

How AI was used to build this project (transparency for evaluators):

- **AI coding assistant (Trae / DeepSeek):** scaffolding, refactors, doc drafting, and review.
  All logic was reviewed, understood, and tested by the author.
- **Groq API (`groq-sdk`, Llama / GPT-OSS family):** the *runtime* LLM behind the agent, invoked
  with `json_object` response format. Model chosen via `GROQ_MODEL`, with an automatic fallback
  chain on HTTP `429`.
- **Guardrails around the LLM:** the model proposes; deterministic code disposes. `STOP`, PII
  masking, date/pincode validation, and the no-promise blocker are plain code, not model calls.
- **Prompt tuning:** `ADDRESS_ISSUE` confirmation fast-path, hostile-message `CLOSE_POLITE`
  precedence, and strict JSON-only output were tuned against real eval failures.
- **No secrets in history:** Groq keys and Mongo URIs live only in server-side `.env`
  (gitignored); `.env.example` holds placeholders.
