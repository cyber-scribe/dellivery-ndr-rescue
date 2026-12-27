# Discovery Note — Dellivery NDR Rescue

## 1. Problem Context, Users & Pain Points
Dellivery fulfills COD orders for ~2,000 D2C brands. Roughly **18% of COD orders fail on the first delivery attempt** (unreachable customer, address issue, future delivery request, refusal, or cash unavailable). Every failed order that converts to **RTO (Return to Origin)** costs the brand **₹150–₹200** in two-way freight.

- **Gurugram NDR Ops Desk (40 agents)**: Works manually off exported spreadsheets, cold-calling customers hours after the failed attempt and reaching only **~35%**—often after the courier has already initiated RTO.
- **D2C Brands**: Losing margin to preventable RTOs (pilot brand baseline: **31%** RTO rate) and escalating churn risk when delivery recovery misses the SLA.
- **COD Shoppers**: Ignore unknown calls but respond quickly on WhatsApp—especially in their own language (**English, Hinglish, Devanagari Hindi, and Tamil**). Note that `613 / 2,000` pilot NDR records have `preferred_language: null`, so language detection must adapt dynamically per reply.

## 2. Today's Workflow vs. Automated Rescue Loop

| Stage | Today (Manual) | Automated (Dellivery NDR Rescue) |
| :--- | :--- | :--- |
| Trigger | Spreadsheet export hours later | TMS webhook + paginated `GET /v1/ndr` polling |
| Outreach | Cold phone calls (~35% reach) | Proactive WhatsApp message within minutes in customer's language |
| Qualification | Ad-hoc notes; invalid pincodes slip through | Structured Groq LLM agent + deterministic `checkPincode` & IST Sunday-skip checks |
| Write-Back | Manual TMS entry; risk of double reschedules | Synchronous idempotent POSTs with SHA-256 `Idempotency-Key` |
| Escalation | Missed edge cases & unlogged calls | 1-time reminder cap, instant `STOP` opt-out, polite abuse close, Human Takeover + full audit timeline |

## 3. Measurable Week-1 & Pilot Success Metrics

| Metric | Baseline | Target | How Measured |
| :--- | :--- | :--- | :--- |
| Time to First Contact | Hours (manual sheet) | **< 30 min** | `OUTREACH_SENT - attempted_at` |
| Pilot Brand RTO Rate | **31%** | **< 24%** (≥ 7 pt reduction) | `RTO` cases ÷ total closed pilot NDRs |
| Re-attempt Success Rate | ~35% reached manually | **> 70%** | Rescheduled deliveries completed ÷ total scheduled |
| Median Time to Resolve | 6–12+ hours | **< 2 hours** | Median `updatedAt - createdAt` across `RESCUED` + `RTO` |
| AI Cost / Rescued Shipment | N/A | **≤ ₹10 / rescue** | Logged LLM `token_cost_inr` ÷ rescued shipments (vs. ₹150–₹200 saved) |
| Safety & Eval Compliance | N/A | **100% `STOP`, 0 false promises, 0 PII leaks** | G1 benchmark (`docs/eval_report.json`) |

## 4. Scope vs. Non-Scope

**In Scope (Shipped MVP)**
- Resilient TMS integration (`tmsClient.js`): dynamic per-call Bearer keys, `30 req/min` per-key limiter, `429 Retry-After`, `5xx`/timeout backoff, auto-pagination, deterministic `Idempotency-Key` writes.
- Multilingual WhatsApp rescue agent across all 5 `reason_code` flows (`CUSTOMER_NOT_REACHABLE` 37.9%, `ADDRESS_ISSUE` 23.1%, `FUTURE_DELIVERY_REQUESTED` 13.5%, `CUSTOMER_REFUSED` 13.3%, `COD_NOT_READY` 12.3%).
- Deterministic safety layer: PII masking before LLM/logs, immediate `STOP` opt-out (EN/Hinglish/HI/TA), IST `today..+3` non-Sunday validation, pincode serviceability check, no-false-promise blocker, max 1 reminder.
- Ops Console + live WhatsApp simulator: KPI strip, filtered case queue, Human Takeover switch, manual ops reply, vertical audit timeline, and one-click sandbox NDR simulator.
- Automated grader hooks (`/api/eval/conversations`, `/api/eval/conversations/:id/messages`) gated by `ENABLE_EVAL_HOOKS=true` and G1 300-conversation eval harness.

**Out of Scope (Non-Scope for Pilot)**
- Production Meta WhatsApp Business API template approval & BSP billing.
- Issuing refunds, coupons, discounts, or modifying shipping fees.
- Full outbound voice calling / IVR carrier integration (future phase for non-responders).
- Enterprise SSO / multi-role RBAC beyond pilot ops access.
- Real payment gateway checkout (prepaid link dispatch stays owned by the TMS).

## 5. Key Operational Risks & Mitigations

| Risk | Impact | Mitigation |
| :--- | :--- | :--- |
| **Flaky TMS (`5xx`, `429`, dropped write responses)** | Missed updates or double reschedules / courier penalties | Sliding-window `30 req/min` limiter, `Retry-After` pauses, exponential backoff + jitter, deterministic SHA-256 `Idempotency-Key` reused on every retry. |
| **Dropped TMS webhooks** | NDRs turn into RTO silently | Mandatory paginated polling of `GET /v1/ndr` alongside webhook ingestion. |
| **Sunday / IST date boundary errors** | Invalid reschedule rejected or wasted courier trip | Strict `Asia/Kolkata` (`UTC+05:30`) `today..+3` calendar check rejecting Sundays **before** any TMS write. |
| **Invalid / unserviceable pincodes** | Failed 2nd delivery attempt | Hard `GET /v1/pincodes/{pincode}` check before calling `/address` (rejects 5-digit/unserviceable pins like `41102`, `11001`). |
| **Hallucinated discounts / refunds** | Direct financial liability billed by brands | System prompt policy + deterministic post-LLM regex/phrase blocker across EN/Hinglish/HI/TA; returns safe refusal template on hit. |
| **Abusive or hostile customers** | Brand reputation & agent burnout | Calm polite close with zero argument, no RTO/opt-out penalty write-back, full visibility on Ops Console timeline. |
| **PII leakage to 3rd-party LLM / logs** | Legal & privacy breach | Regex PII masking (`phone`, `email`, `house/street`) pre-LLM and in logs, only masked transcripts sent to the model, local server-side address parsing, hidden `tms_api_key` (`select: false`). |
| **Message fatigue / opt-out violation** | Spam complaints & regulatory risk | Hard `reminder_sent` cap (max 1 reminder) and deterministic pre-LLM `STOP` check locking the case permanently. |
