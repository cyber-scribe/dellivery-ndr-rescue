# Dellivery NDR Rescue — Architecture

This document covers the system **diagram**, the **data model**, and the **engineering trade-offs** behind Dellivery NDR Rescue. For setup and the grader contract, see [README.md](./README.md).

---

## 1. System Diagram

```mermaid
flowchart LR
    TMS["TMS API\n(30 req/min, 429 Retry-After, 5xx)"] -->|"Webhook + Paginated Polling"| ORCH["Agent Orchestrator\n(Groq + Structured JSON)"]
    ORCH <-->|"Pre / Post Checks"| SAFE["Safety Guard\n(PII Mask, STOP, IST Dates, No-Promise)"]
    ORCH <-->|"REST API"| UI["WhatsApp Simulator\n& Ops Console (React + Vite)"]
    ORCH <-->|"Env-gated Hooks"| EVAL["Automated Grader\n(/api/eval/conversations)"]
    ORCH -->|"SHA-256 Idempotency-Key"| TMS
    ORCH --> DB[("MongoDB\nShipmentCase + Timeline")]
    DB --> UI

```

**ASCII fallback**

```text
                 ┌──────────────────────────────┐
   TMS API ──────►│      Agent Orchestrator      │◄────► Safety Guard
 (webhook + poll) │  (Groq, structured JSON out) │      (code, no LLM)
                 └───────┬──────────┬───────────┘
                         │          │
        WhatsApp / Ops ◄─┘          └─► /api/eval/* grader hooks (env-gated)
                         │
                         ▼
        Idempotent TMS Write-Back ──► MongoDB (ShipmentCase + timeline)

```

**Request lifecycle**

1. TMS notifies us of an NDR (webhook) or we poll `GET /v1/ndr` until drained.

2. `ShipmentCase` is created/updated; the agent sends a proactive multilingual opening.

3. Customer replies → **pre-LLM** guard masks PII and catches `STOP`.

4. LLM returns a structured JSON decision (`reply_text`, `action`, `action_payload`, `reasoning`).

5. **Post-LLM** guard blocks false promises; deterministic code validates the action.

6. The action is written to the TMS with a deterministic `Idempotency-Key`.

7. Every message, decision, and write is appended to the case timeline.

---

## 2. Data Model

**`ShipmentCase`** (Mongoose) — the single unit of work.

| Field | Type | Notes |
| :--- | :--- | :--- |
| `awb` | String | Air waybill; indexed |
| `tms_api_key` | String | **`select: false`** + stripped in `toJSON`/`toObject` — never serialized |
| `brand_id` | String | Tenant/brand scope; indexed |
| `reason_code` | String (enum) | `CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY` |
| `language` | String (enum) | `en`, `hinglish`, `hi`, `ta` |
| `status` | String (enum) | `OPEN`, `RESCUED`, `RTO`, `OPTED_OUT`, `HUMAN_TAKEOVER` |
| `customer_phone` | String | `whatsapp:+<cc><number>`; maps inbound messages to the latest active case |
| `messages[]` | Subdoc | `{ sender, text, masked_text, timestamp }` — `masked_text` is what leaves the server |
| `timeline[]` | Subdoc | `{ event_type, details, timestamp }` — full audit trail |
| `reminder_sent` | Boolean | Enforces the **max-1 reminder** rule |
| `token_cost_inr` | Number | Per-case LLM cost for ROI math |

**Indexes**

- `{ awb: 1, brand_id: 1 }` — prevents duplicate open cases per tenant.

- Individual indexes on `awb`, `brand_id`, `reason_code`, `language`, `status` for the Ops Console queue filters.

**Message senders**: `customer`, `agent`, `human_ops`, `system`.

---

## 3. Engineering Trade-Offs

- **AI for reading, code for rules.** The LLM only produces a structured decision; plain `if`
  checks enforce hard rules (valid IST date, serviceable pin, no money promises). This keeps
  `STOP` free/instant and compliance auditable.

- **Idempotent writes over optimistic writes.** The sandbox can perform a write but drop the
  response. Every write carries `sha256(awb : action : payload)`, so a retry replays the
  original result instead of double-booking a courier.

- **Rate-limit-aware, not rate-limit-crashing.** A per-key sliding window (`30 req/min`),
  `429 Retry-After` pause, and `5xx` exponential backoff with jitter. A separate model fallback
  chain absorbs Groq `429`s so a throttled model never kills a conversation.

- **PII stays on our server.** Phone, email, and house/street lines are masked before any LLM
  call or log write; only masked transcripts leave the process.

- **Reliability over channel breadth.** Effort went into the TMS client, safety rules, audit
  timeline, human takeover, and grader hooks — explicitly *not* Meta template approval,
  voice/IVR, or payment gateways.

- **Free-tier-aware evaluation.** A mock TMS plus a small throttled eval slice keeps the
  `100 req/day` and `8,000 TPM` limits from distorting the benchmark.

- **Single source of truth.** Inbound WhatsApp relies on `customer_phone` mapping to the latest
  active `OPEN`/`HUMAN_TAKEOVER` case, avoiding ambiguous case selection.

---

## 4. API Surface (summary)

| Method | Path | Purpose |
| :--- | :--- | :--- |
| GET | `/health` | Liveness + DB state + `eval_hooks_enabled` |
| GET | `/api/ops/metrics` | KPI aggregates |
| GET | `/api/ops/cases` | Filtered case queue |
| GET | `/api/ops/cases/:id` | Single case + timeline |
| POST | `/api/ops/cases/:id/takeover` | Toggle Human Takeover |
| POST | `/api/ops/cases/:id/human-reply` | Ops agent replies |
| POST | `/api/ops/cases/:id/close` | Close a case |
| POST | `/api/ops/cases/:id/reminder` | Send the one-time reminder |
| POST | `/api/ops/simulate-ndr` | Inject an NDR (demo/eval) |
| POST | `/api/eval/conversations` | Grader: start conversation (env-gated) |
| POST | `/api/eval/conversations/:id/messages` | Grader: send reply (env-gated) |
