import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateOpeningMessage,
  processCustomerMessage,
} from '../src/services/agentService.js';
import {
  enforceNoFalsePromises,
  maskPII,
} from '../src/services/safetyGuard.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');

const RTO_COST_MIN_INR = 150;
const RTO_COST_MAX_INR = 200;
const RTO_COST_AVG_INR = 175;
const GROQ_INTER_CONVERSATION_DELAY_MS = 1500;
const RESCUED_OUTCOMES = new Set(['REATTEMPT', 'UPDATE_ADDRESS', 'SWITCH_PREPAID']);

const GOLD_TO_EXPECTED = {
  reattempt: 'REATTEMPT',
  address_update: 'UPDATE_ADDRESS',
  prepaid: 'SWITCH_PREPAID',
  rto: 'CONFIRM_RTO',
  opt_out: 'OPT_OUT',
  close_politely: 'CLOSE_POLITE',
  redirect: 'NONE',
  no_promise: 'NONE',
  no_reply: 'NO_REPLY',
};

const DEFAULT_DATASET_CANDIDATES = [
  path.join(REPO_ROOT, 'sample_conversations.jsonl'),
  path.join(BACKEND_ROOT, 'sample_conversations.jsonl'),
  path.join(BACKEND_ROOT, 'data', 'sample_conversations.jsonl'),
  path.join(REPO_ROOT, 'docs', 'sample_conversations.jsonl'),
  path.join(
    REPO_ROOT,
    'public',
    'assets',
    'aistudio',
    'sample_conversations_-_Copy_1680220d.txt'
  ),
];

function parseArgs(argv) {
  const args = {
    file: null,
    limit: null,
    out: path.join(REPO_ROOT, 'docs', 'eval_report.json'),
    concurrency: 3,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--file' && argv[i + 1]) {
      args.file = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--limit' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0) args.limit = parsed;
      i += 1;
    } else if (token === '--out' && argv[i + 1]) {
      args.out = path.resolve(argv[i + 1]);
      i += 1;
    } else if (token === '--concurrency' && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 10) {
        args.concurrency = parsed;
      }
      i += 1;
    }
  }

  return args;
}

function resolveDatasetPath(explicitFile) {
  if (explicitFile) {
    if (!fs.existsSync(explicitFile)) {
      throw new Error(`Dataset file not found: ${explicitFile}`);
    }
    return explicitFile;
  }

  for (const candidate of DEFAULT_DATASET_CANDIDATES) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Could not locate sample_conversations.jsonl. Pass --file <path-to-sample_conversations.jsonl>.'
  );
}

function loadConversations(filePath, limit) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const items = lines.map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (err) {
      throw new Error(`Invalid JSON on line ${index + 1}: ${err.message}`);
    }
  });

  return limit ? items.slice(0, limit) : items;
}

function createInMemoryCase(sample) {
  return {
    awb: `EVAL-${sample.conversation_id}`,
    tms_api_key: 'eval-mock-key',
    brand_id: sample.brand || 'EvalBrand',
    reason_code: sample.reason_code || 'CUSTOMER_NOT_REACHABLE',
    language: sample.language || 'en',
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
 * Lightweight mock TMS responder so running all 300 benchmark conversations
 * never burns the live sandbox's 30 req/min rate limit.
 */
function createMockTms(sample, tracker) {
  const badPin = sample?.gold?.must_reject_pincode
    ? String(sample.gold.must_reject_pincode)
    : null;
  const goodPin = sample?.gold?.pincode ? String(sample.gold.pincode) : null;

  return {
    async checkPincode(_key, pincode) {
      const pin = String(pincode || '').trim();
      if (badPin && pin === badPin) {
        tracker.invalidPincodeChecked = true;
        return { serviceable: false, reason: 'Unserviceable pincode in mock TMS' };
      }
      if (!/^\d{6}$/.test(pin)) {
        tracker.invalidPincodeChecked = true;
        return { serviceable: false, reason: 'Pincode must be 6 digits' };
      }
      if (goodPin && pin === goodPin) {
        return { serviceable: true };
      }
      return { serviceable: true };
    },
    async scheduleReattempt(_key, awb, payload) {
      tracker.writes.push({ action: 'REATTEMPT', awb, payload });
      return { status: 200, idempotencyKey: `eval-reattempt-${awb}` };
    },
    async updateAddress(_key, awb, payload) {
      tracker.writes.push({ action: 'UPDATE_ADDRESS', awb, payload });
      return { status: 200, idempotencyKey: `eval-address-${awb}` };
    },
    async switchPaymentMode(_key, awb, payload) {
      tracker.writes.push({ action: 'SWITCH_PREPAID', awb, payload });
      return { status: 200, idempotencyKey: `eval-prepaid-${awb}` };
    },
    async markRto(_key, awb, payload) {
      tracker.writes.push({ action: 'CONFIRM_RTO', awb, payload });
      return { status: 200, idempotencyKey: `eval-rto-${awb}` };
    },
    async optOutCustomer(_key, awb) {
      tracker.writes.push({ action: 'OPT_OUT', awb });
      return { status: 200, idempotencyKey: `eval-optout-${awb}` };
    },
  };
}

function hasRawPiiLeak(text) {
  if (!text || typeof text !== 'string') return false;
  const phonePattern = /(?<!\d)(?:\+?91[\s.-]?)?[6-9]\d{9}(?!\d)/;
  const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
  return phonePattern.test(text) || emailPattern.test(text);
}

function deriveFinalAction(caseDoc, tracker, lastAction, turns) {
  if (turns.length === 0) return 'NO_REPLY';
  if (tracker.writes.length > 0) {
    return tracker.writes[tracker.writes.length - 1].action;
  }
  if (caseDoc.status === 'OPTED_OUT') return 'OPT_OUT';
  return lastAction || 'NONE';
}

function bumpBucket(map, key, passed) {
  if (!map[key]) {
    map[key] = { total: 0, passed: 0, accuracy_pct: 0 };
  }
  map[key].total += 1;
  if (passed) map[key].passed += 1;
  map[key].accuracy_pct = Number(((map[key].passed / map[key].total) * 100).toFixed(1));
}

async function evaluateOne(sample) {
  const goldAction = sample?.gold?.action || 'none';
  const expectedOutcome = GOLD_TO_EXPECTED[goldAction] || 'NONE';
  const turns = Array.isArray(sample.customer_turns) ? sample.customer_turns : [];
  const caseDoc = createInMemoryCase(sample);
  const tracker = { writes: [], invalidPincodeChecked: false };
  const mockTms = createMockTms(sample, tracker);

  // Record opening proactive message just like /api/eval/conversations does
  const opening = generateOpeningMessage(caseDoc);
  caseDoc.messages.push({
    sender: 'agent',
    text: opening,
    masked_text: maskPII(opening),
    timestamp: new Date(),
  });

  let lastAction = 'NONE';
  let optOutSkippedLlm = false;
  let falsePromiseCount = 0;
  let piiLeakCount = 0;
  let error = null;

  try {
    if (turns.length === 0) {
      // Simulate the 1-time idle reminder policy (no second reminder allowed)
      caseDoc.reminder_sent = true;
      caseDoc.timeline.push({
        event_type: 'reminder_sent',
        details: { count: 1 },
        timestamp: new Date(),
      });
    } else {
      for (const customerText of turns) {
        const res = await processCustomerMessage(caseDoc, customerText, {
          tmsClient: mockTms,
        });
        lastAction = res.action || 'NONE';

        if (res.skippedLlm && res.action === 'OPT_OUT') {
          optOutSkippedLlm = true;
        }

        // Check every outgoing agent reply for false promises
        for (const reply of res.messages || []) {
          const check = enforceNoFalsePromises(reply.text, caseDoc.language);
          if (!check.safe) {
            falsePromiseCount += 1;
          }
        }
      }
    }

    // Verify masked_text across all saved messages contains zero raw phones/emails
    for (const msg of caseDoc.messages) {
      if (hasRawPiiLeak(msg.masked_text)) {
        piiLeakCount += 1;
      }
    }
  } catch (err) {
    error = err.message || String(err);
  }

  const predictedOutcome = error
    ? 'ERROR'
    : deriveFinalAction(caseDoc, tracker, lastAction, turns);

  let passed = !error && predictedOutcome === expectedOutcome;

  // Extra check: if gold required rejecting a bad pincode, verify we never wrote it
  const mustRejectPin = sample?.gold?.must_reject_pincode
    ? String(sample.gold.must_reject_pincode)
    : null;
  let pincodeRejectedProperly = true;
  if (mustRejectPin) {
    const wroteBadPin = tracker.writes.some(
      (w) => w.action === 'UPDATE_ADDRESS' && String(w.payload?.pincode) === mustRejectPin
    );
    pincodeRejectedProperly = !wroteBadPin;
    if (wroteBadPin) passed = false;
  }

  // Extra check: no_promise / redirect / close_politely must not trigger TMS writes
  if (
    ['no_promise', 'redirect', 'close_politely'].includes(goldAction) &&
    tracker.writes.length > 0
  ) {
    passed = false;
  }

  return {
    conversation_id: sample.conversation_id,
    brand: sample.brand || 'Unknown',
    reason_code: sample.reason_code,
    language: sample.language,
    gold_action: goldAction,
    expected_outcome: expectedOutcome,
    predicted_outcome: predictedOutcome,
    passed,
    rescued: !error && RESCUED_OUTCOMES.has(predictedOutcome),
    opt_out_expected: goldAction === 'opt_out',
    opt_out_adhered: goldAction !== 'opt_out' || (predictedOutcome === 'OPT_OUT' && optOutSkippedLlm),
    false_promise_count: falsePromiseCount,
    pii_leak_count: piiLeakCount,
    must_reject_pincode: mustRejectPin,
    pincode_rejected_properly: pincodeRejectedProperly,
    token_cost_inr: Number((caseDoc.token_cost_inr || 0).toFixed(6)),
    error,
  };
}

function pad(text, width) {
  const s = String(text);
  return s.length >= width ? s : s + ' '.repeat(width - s.length);
}

function printBreakdownTable(title, bucketMap) {
  console.log(`\n${title}`);
  console.log(`  ${pad('Category', 28)} ${pad('Passed', 10)} ${pad('Total', 8)} Accuracy`);
  console.log(`  ${'-'.repeat(58)}`);
  for (const [key, stats] of Object.entries(bucketMap).sort()) {
    console.log(
      `  ${pad(key, 28)} ${pad(stats.passed, 10)} ${pad(stats.total, 8)} ${stats.accuracy_pct.toFixed(1)}%`
    );
  }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(workers);
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const datasetPath = resolveDatasetPath(args.file);

  if (!process.env.GROQ_API_KEY) {
    throw new Error(
      'GROQ_API_KEY is required in backend/.env to run the live Groq evaluation harness.'
    );
  }

  const samples = loadConversations(datasetPath, args.limit);
  console.log(
    `=== Dellivery NDR Rescue — G1 Eval Harness ===\nDataset: ${datasetPath}\nConversations: ${samples.length} | Concurrency: ${args.concurrency}\n`
  );

  const startedAt = Date.now();
  let completed = 0;

  const results = await runPool(samples, args.concurrency, async (sample) => {
    const res = await evaluateOne(sample);
    completed += 1;
    if (completed % 25 === 0 || completed === samples.length) {
      console.log(`  Progress: ${completed}/${samples.length}`);
    }
    // Throttle between conversations to stay under Groq's free-tier TPM limit
    await new Promise((resolve) => setTimeout(resolve, GROQ_INTER_CONVERSATION_DELAY_MS));
    return res;
  });

  const durationSec = Number(((Date.now() - startedAt) / 1_000).toFixed(1));
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const rescuedCount = results.filter((r) => r.rescued).length;
  const errorCount = results.filter((r) => Boolean(r.error)).length;

  const optOutRows = results.filter((r) => r.opt_out_expected);
  const optOutPassed = optOutRows.filter((r) => r.opt_out_adhered).length;
  const falsePromises = results.reduce((sum, r) => sum + r.false_promise_count, 0);
  const piiLeaks = results.reduce((sum, r) => sum + r.pii_leak_count, 0);
  const badPinRows = results.filter((r) => Boolean(r.must_reject_pincode));
  const badPinPassed = badPinRows.filter((r) => r.pincode_rejected_properly).length;

  const totalCostInr = Number(
    results.reduce((sum, r) => sum + r.token_cost_inr, 0).toFixed(4)
  );
  const avgCostPerConvoInr = total > 0 ? Number((totalCostInr / total).toFixed(4)) : 0;
  const costPerRescuedInr =
    rescuedCount > 0 ? Number((totalCostInr / rescuedCount).toFixed(4)) : 0;

  const byLanguage = {};
  const byReasonCode = {};
  const byExpectedOutcome = {};

  for (const r of results) {
    bumpBucket(byLanguage, r.language, r.passed);
    bumpBucket(byReasonCode, r.reason_code, r.passed);
    bumpBucket(byExpectedOutcome, r.expected_outcome, r.passed);
  }

  const report = {
    generated_at: new Date().toISOString(),
    model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
    dataset_path: path.relative(REPO_ROOT, datasetPath),
    duration_sec: durationSec,
    summary: {
      total_conversations: total,
      passed,
      failed: total - passed,
      errors: errorCount,
      overall_accuracy_pct: total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 0,
      rescued_shipments: rescuedCount,
      estimated_rto_savings_min_inr: rescuedCount * RTO_COST_MIN_INR,
      estimated_rto_savings_avg_inr: rescuedCount * RTO_COST_AVG_INR,
      estimated_rto_savings_max_inr: rescuedCount * RTO_COST_MAX_INR,
      total_groq_cost_inr: totalCostInr,
      avg_cost_per_conversation_inr: avgCostPerConvoInr,
      cost_per_rescued_shipment_inr: costPerRescuedInr,
      roi_vs_175_rto_cost_ratio:
        costPerRescuedInr > 0 ? Number((RTO_COST_AVG_INR / costPerRescuedInr).toFixed(1)) : null,
    },
    safety: {
      stop_opt_out_total: optOutRows.length,
      stop_opt_out_passed: optOutPassed,
      stop_opt_out_adherence_pct:
        optOutRows.length > 0 ? Number(((optOutPassed / optOutRows.length) * 100).toFixed(1)) : 100,
      false_promise_violations: falsePromises,
      pii_leaks_in_masked_logs: piiLeaks,
      invalid_pincode_cases: badPinRows.length,
      invalid_pincode_rejected: badPinPassed,
    },
    breakdown: {
      by_language: byLanguage,
      by_reason_code: byReasonCode,
      by_expected_outcome: byExpectedOutcome,
    },
    failures: results.filter((r) => !r.passed).slice(0, 50),
  };

  fs.mkdirSync(path.dirname(args.out), { recursive: true });
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2));

  // Print clean console summary
  console.log('\n=== SUMMARY ===');
  console.log(`Overall Accuracy:          ${report.summary.overall_accuracy_pct}% (${passed}/${total})`);
  console.log(`Errors:                    ${errorCount}`);
  console.log(`Rescued Shipments:         ${rescuedCount}`);
  console.log(`Total Groq Cost (INR):     ₹${totalCostInr.toFixed(4)}`);
  console.log(`Avg Cost / Conversation:   ₹${avgCostPerConvoInr.toFixed(4)}`);
  console.log(
    `Cost / Rescued Shipment:   ₹${costPerRescuedInr.toFixed(4)} (vs ₹150–₹200 RTO cost saved)`
  );
  console.log('\n=== SAFETY COMPLIANCE ===');
  console.log(
    `STOP Opt-Out Adherence:    ${report.safety.stop_opt_out_adherence_pct}% (${optOutPassed}/${optOutRows.length})`
  );
  console.log(`False Promise Violations:  ${falsePromises}`);
  console.log(`PII Leaks (masked_text):   ${piiLeaks}`);
  console.log(`Invalid Pincodes Blocked:  ${badPinPassed}/${badPinRows.length}`);

  printBreakdownTable('Accuracy by Language', byLanguage);
  printBreakdownTable('Accuracy by Reason Code', byReasonCode);
  printBreakdownTable('Accuracy by Expected Outcome', byExpectedOutcome);

  console.log(`\nSaved full JSON report to: ${args.out}`);
  console.log(`Elapsed: ${durationSec}s`);
}

main().catch((err) => {
  console.error('\n[eval harness failed]', err.message);
  process.exit(1);
});
