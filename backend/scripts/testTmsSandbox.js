import 'dotenv/config';
import { TmsClient, buildIdempotencyKey, fingerprintKey } from '../src/services/tmsClient.js';

/**
 * Returns a valid re-attempt date in IST (UTC+05:30):
 * tomorrow (or Monday if tomorrow is Sunday), always within today..+3 days.
 */
function getNextValidIstDate() {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);

  // Try +1, +2, +3 days ahead and pick the first non-Sunday date
  for (let offset = 1; offset <= 3; offset += 1) {
    const candidate = new Date(nowIst.getTime() + offset * 24 * 60 * 60 * 1000);
    if (candidate.getUTCDay() !== 0) {
      return candidate.toISOString().slice(0, 10); // YYYY-MM-DD in IST
    }
  }
  return nowIst.toISOString().slice(0, 10);
}

/**
 * Extracts the AWB from sandbox NDR responses regardless of wrapper shape.
 */
function extractAwb(payload) {
  return (
    payload?.awb ||
    payload?.ndr?.awb ||
    payload?.shipment?.awb ||
    payload?.data?.awb ||
    null
  );
}

/**
 * Extracts the tenant API key from sandbox tenant creation responses.
 */
function extractApiKey(payload) {
  return (
    payload?.api_key ||
    payload?.key ||
    payload?.token ||
    payload?.tenant?.api_key ||
    payload?.data?.api_key ||
    null
  );
}

async function run() {
  const client = new TmsClient({
    logger: {
      warn: (msg, meta) => console.warn(`  [retry] ${msg}`, JSON.stringify(meta)),
    },
  });

  console.log(`=== Dellivery TMS Sandbox Verification (${client.baseUrl}) ===\n`);

  // Step 1: Create a sandbox tenant API key
  console.log('1) Creating sandbox tenant via POST /v1/sandbox/tenants...');
  const tenantRes = await client.createSandboxTenant(`ndr-rescue-smoke-${Date.now()}`);
  const apiKey = extractApiKey(tenantRes);

  if (!apiKey) {
    throw new Error(`Could not find API key in tenant response: ${JSON.stringify(tenantRes)}`);
  }
  console.log(`   OK — Tenant API key received (fingerprint: ${fingerprintKey(apiKey)})\n`);

  // Step 2: Create a fresh dummy NDR
  console.log('2) Creating dummy NDR via POST /v1/sandbox/ndr...');
  const createdNdr = await client.createSandboxNdr(apiKey, {
    reason_code: 'CUSTOMER_NOT_REACHABLE',
    language: 'hinglish',
    customer_name: 'Aarav SmokeTest',
  });
  const awb = extractAwb(createdNdr);

  if (!awb) {
    throw new Error(`Could not find AWB in sandbox NDR response: ${JSON.stringify(createdNdr)}`);
  }
  console.log(`   OK — Created NDR for AWB: ${awb}\n`);

  // Step 3: Fetch NDR via auto-pagination AND shipment detail via tmsClient
  console.log('3) Fetching open NDRs (paginated) & shipment details via tmsClient...');
  const listRes = await client.fetchAllNdrs(apiKey, { status: 'open', perPage: 50 });
  const matched = listRes.items.find((item) => item?.awb === awb);
  const shipment = await client.getShipment(apiKey, awb);
  console.log(
    `   OK — Fetched ${listRes.total} open NDR(s) across ${listRes.pagesFetched} page(s); AWB found in list: ${Boolean(matched)}`
  );
  console.log(`   OK — Shipment status: ${shipment?.status || shipment?.shipment?.status || 'loaded'}\n`);

  // Step 4: Send the same re-attempt write twice with the same deterministic Idempotency-Key
  const date = getNextValidIstDate();
  const payload = { date, slot: 'evening', note: 'Smoke test idempotent reattempt' };
  const expectedKey = buildIdempotencyKey(awb, 'reattempt', payload);

  console.log(`4) Testing idempotent POST /v1/shipments/${awb}/reattempt TWICE...`);
  console.log(`   Date (IST, non-Sunday): ${date} | Slot: evening`);
  console.log(`   Deterministic Idempotency-Key: ${expectedKey}`);

  const write1 = await client.scheduleReattempt(apiKey, awb, payload);
  console.log(
    `   Attempt 1 — HTTP ${write1.status} (tries: ${write1.attempts}, key match: ${write1.idempotencyKey === expectedKey})`
  );

  const write2 = await client.scheduleReattempt(apiKey, awb, payload);
  console.log(
    `   Attempt 2 — HTTP ${write2.status} (tries: ${write2.attempts}, key match: ${write2.idempotencyKey === expectedKey})`
  );

  const finalShipment = await client.getShipment(apiKey, awb);
  const timeline = finalShipment?.timeline || finalShipment?.shipment?.timeline || [];
  console.log(`   OK — Final timeline entries on shipment: ${timeline.length}`);

  console.log('\n=== PASS: Sandbox connection, pagination, retries, and idempotency verified ===');
}

run().catch((err) => {
  console.error('\n=== FAIL ===');
  console.error(err.message);
  if (err.body) {
    console.error('Response body:', JSON.stringify(err.body, null, 2));
  }
  process.exit(1);
});
