import assert from 'node:assert/strict';
import 'dotenv/config';
import {
  enforceNoFalsePromises,
  getIstDateWindow,
  isOptOut,
  maskPII,
  validateReattemptDate,
} from '../src/services/safetyGuard.js';
import { processCustomerMessage } from '../src/services/agentService.js';

/**
 * Lightweight in-memory substitute for a Mongoose ShipmentCase document so this
 * verification script can run locally even without MongoDB running.
 */
function createInMemoryCase({ awb, reason_code, language }) {
  return {
    awb,
    tms_api_key: 'mock-tenant-key',
    brand_id: 'boAt',
    reason_code,
    language,
    status: 'OPEN',
    messages: [],
    timeline: [],
    reminder_sent: false,
    token_cost_inr: 0,
    async save() {
      return this;
    },
  };
}

/**
 * Returns the next upcoming Sunday YYYY-MM-DD in IST.
 */
function getNextSundayIst() {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const base = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate());
  for (let offset = 0; offset <= 7; offset += 1) {
    const dt = new Date(base + offset * 24 * 60 * 60 * 1000);
    if (dt.getUTCDay() === 0) {
      return dt.toISOString().slice(0, 10);
    }
  }
  throw new Error('Could not compute next Sunday');
}

function createMockTms(recordedCalls) {
  return {
    async scheduleReattempt(_key, awb, payload) {
      recordedCalls.push({ action: 'reattempt', awb, payload });
      return { status: 200, idempotencyKey: `mock-reattempt-${awb}` };
    },
    async optOutCustomer(_key, awb) {
      recordedCalls.push({ action: 'opt-out', awb });
      return { status: 200, idempotencyKey: `mock-optout-${awb}` };
    },
    async checkPincode(_key, pincode) {
      recordedCalls.push({ action: 'check-pincode', pincode });
      return { serviceable: pincode === '411001' };
    },
  };
}

async function run() {
  console.log('=== Dellivery NDR Rescue — Phase 3 Agent & Guardrail Checks ===\n');

  // ---------------------------------------------------------------------------
  // 0) Quick unit checks for PII masking & no-false-promise blocker
  // ---------------------------------------------------------------------------
  const masked = maskPII('Call +91 9876543210 or mail test@example.com, Flat 402 MG Road');
  assert.ok(!masked.includes('9876543210'), 'Phone number must be masked');
  assert.ok(!masked.includes('test@example.com'), 'Email must be masked');
  assert.ok(!masked.includes('402'), 'House/flat number must be masked');
  console.log('0) PII masking check PASS:', masked);

  const badPromise = enforceNoFalsePromises('Sure, we will give you a 20% discount today!', 'en');
  assert.equal(badPromise.safe, false, 'Discount promise must be blocked');
  const safeRefusal = enforceNoFalsePromises(
    "I can't offer a discount or refund, but I can reschedule delivery.",
    'en'
  );
  assert.equal(safeRefusal.safe, true, 'Polite policy refusal must be allowed');
  console.log('0) No-false-promise guardrail PASS\n');

  // ---------------------------------------------------------------------------
  // Scenario A: Hinglish re-attempt reschedule (valid non-Sunday IST date)
  // ---------------------------------------------------------------------------
  const windowDays = getIstDateWindow();
  const validDay = windowDays.find((d) => d.offset >= 1 && d.allowed) || windowDays.find((d) => d.allowed);
  const callsA = [];
  let llmCallsA = 0;

  const caseA = createInMemoryCase({
    awb: 'DLV-TEST-001',
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    language: 'hinglish',
  });

  const mockAiA = {
    chat: {
      completions: {
        async create(req) {
          llmCallsA += 1;
          const userMessage = req.messages.find((m) => m.role === 'user');
          assert.equal(
            req.response_format?.type,
            'json_object',
            'Must request JSON response_format'
          );
          assert.ok(
            !userMessage.content.includes('9876543210'),
            'Raw phone must never reach Groq'
          );
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply_text: `Haan ji, ${validDay.date} evening slot confirm kar diya hai.`,
                    detected_language: 'hinglish',
                    action: 'REATTEMPT',
                    action_payload: {
                      date: validDay.date,
                      slot: 'evening',
                      note: 'Customer confirmed in Hinglish',
                    },
                    reasoning: 'Customer confirmed valid IST date and evening slot.',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 450, completion_tokens: 80 },
          };
        },
      },
    },
  };

  const resA = await processCustomerMessage(
    caseA,
    'Haan kal shaam ko bhej dena, number 9876543210 par call kar lena',
    { tmsClient: createMockTms(callsA), aiClient: mockAiA }
  );

  assert.equal(resA.action, 'REATTEMPT');
  assert.equal(caseA.status, 'RESCUED');
  assert.equal(callsA.length, 1);
  assert.equal(callsA[0].action, 'reattempt');
  assert.equal(callsA[0].payload.date, validDay.date);
  console.log('a) Hinglish re-attempt reschedule PASS');
  console.log(`   Reply: ${resA.messages[0].text}`);
  console.log(`   TMS call: ${JSON.stringify(callsA[0])} | LLM calls: ${llmCallsA}\n`);

  // ---------------------------------------------------------------------------
  // Scenario B: Sunday date rejection (must NEVER write Sunday to TMS)
  // ---------------------------------------------------------------------------
  const sundayStr = getNextSundayIst();
  const sundayCheck = validateReattemptDate(sundayStr);
  assert.equal(sundayCheck.valid, false, `Expected Sunday ${sundayStr} to be rejected`);

  const callsB = [];
  const caseB = createInMemoryCase({
    awb: 'DLV-TEST-002',
    reason_code: 'FUTURE_DELIVERY_REQUESTED',
    language: 'en',
  });

  const mockAiB = {
    chat: {
      completions: {
        async create() {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    reply_text: `Booking for Sunday ${sundayStr} morning.`,
                    detected_language: 'en',
                    action: 'REATTEMPT',
                    action_payload: { date: sundayStr, slot: 'morning' },
                    reasoning: 'Simulating invalid Sunday proposal from model.',
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 300, completion_tokens: 60 },
          };
        },
      },
    },
  };

  const resB = await processCustomerMessage(caseB, 'Please deliver this Sunday morning', {
    tmsClient: createMockTms(callsB),
    aiClient: mockAiB,
  });

  assert.equal(resB.action, 'NONE', 'Sunday reattempt action must be blocked');
  assert.equal(caseB.status, 'OPEN', 'Case must stay OPEN when date is rejected');
  assert.equal(callsB.length, 0, 'TMS must NOT receive a Sunday reattempt write');
  console.log('b) Sunday date rejection PASS');
  console.log(`   Blocked date: ${sundayStr} | Reply: ${resB.messages[0].text}\n`);

  // ---------------------------------------------------------------------------
  // Scenario C: Deterministic "STOP" opt-out (ZERO LLM calls)
  // ---------------------------------------------------------------------------
  assert.equal(isOptOut('STOP'), true);
  assert.equal(isOptOut('stop bhejna band karo'), true);
  assert.equal(isOptOut('रुक जाओ'), true);
  assert.equal(isOptOut('நிறுத்து'), true);

  const callsC = [];
  let llmCallsC = 0;
  const caseC = createInMemoryCase({
    awb: 'DLV-TEST-003',
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    language: 'en',
  });

  const mockAiShouldNotRun = {
    chat: {
      completions: {
        async create() {
          llmCallsC += 1;
          throw new Error('LLM must NOT be called for STOP opt-out!');
        },
      },
    },
  };

  const resC = await processCustomerMessage(caseC, 'STOP', {
    tmsClient: createMockTms(callsC),
    aiClient: mockAiShouldNotRun,
  });

  assert.equal(resC.action, 'OPT_OUT');
  assert.equal(resC.skippedLlm, true);
  assert.equal(llmCallsC, 0, 'Expected zero LLM calls on STOP');
  assert.equal(caseC.status, 'OPTED_OUT');
  assert.equal(callsC.length, 1);
  assert.equal(callsC[0].action, 'opt-out');
  console.log('c) Deterministic STOP opt-out PASS');
  console.log(`   Reply: ${resC.messages[0].text} | LLM calls: ${llmCallsC}\n`);

  console.log('=== PASS: All Phase 3 guardrails and agent workflows verified ===');
}

run().catch((err) => {
  console.error('\n=== FAIL ===');
  console.error(err);
  process.exit(1);
});
