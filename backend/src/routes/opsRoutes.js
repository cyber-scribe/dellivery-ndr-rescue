import { Router } from 'express';
import mongoose from 'mongoose';
import { ShipmentCase, CASE_STATUSES, REASON_CODES } from '../models/ShipmentCase.js';
import { tmsClient, fingerprintKey } from '../services/tmsClient.js';
import { generateOpeningMessage, sendReminderIfIdle } from '../services/agentService.js';
import { maskPII } from '../services/safetyGuard.js';

const router = Router();

const ALLOWED_LANGUAGES = ['en', 'hinglish', 'hi', 'ta'];
const RTO_SAVINGS_PER_RESCUE_INR = 175; // Midpoint of ₹150–₹200 two-way freight cost

// Cached in-memory sandbox key so live demos work even without a preconfigured TMS_API_KEY
let cachedDemoTenantKey = null;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLanguage(rawLang) {
  const val = String(rawLang || '').toLowerCase().trim();
  if (val === 'hi' || val === 'hindi') return 'hi';
  if (val === 'ta' || val === 'tamil') return 'ta';
  if (val === 'hinglish') return 'hinglish';
  return 'en';
}

function normalizeReasonCode(rawReason) {
  const upper = String(rawReason || '').toUpperCase().trim();
  return REASON_CODES.includes(upper) ? upper : 'CUSTOMER_NOT_REACHABLE';
}

function extractAwb(payload) {
  return (
    payload?.awb ||
    payload?.ndr?.awb ||
    payload?.shipment?.awb ||
    payload?.data?.awb ||
    null
  );
}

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

async function resolveDemoTmsKey(providedKey) {
  if (typeof providedKey === 'string' && providedKey.trim()) {
    return providedKey.trim();
  }
  if (process.env.TMS_API_KEY && process.env.TMS_API_KEY.trim()) {
    return process.env.TMS_API_KEY.trim();
  }
  if (cachedDemoTenantKey) {
    return cachedDemoTenantKey;
  }
  const tenant = await tmsClient.createSandboxTenant('dellivery-ndr-rescue-demo');
  const key = extractApiKey(tenant);
  if (!key) {
    throw new Error('Could not obtain a demo TMS sandbox API key.');
  }
  cachedDemoTenantKey = key;
  return cachedDemoTenantKey;
}

/**
 * GET /api/ops/metrics
 * Aggregates operational KPIs and estimated RTO savings (₹175 per rescued order).
 */
router.get('/metrics', async (_req, res, next) => {
  try {
    const [summary] = await ShipmentCase.aggregate([
      {
        $project: {
          status: 1,
          token_cost_inr: { $ifNull: ['$token_cost_inr', 0] },
          resolution_minutes: {
            $cond: [
              { $in: ['$status', ['RESCUED', 'RTO']] },
              {
                $divide: [{ $subtract: ['$updatedAt', '$createdAt'] }, 60_000],
              },
              null,
            ],
          },
        },
      },
      {
        $group: {
          _id: null,
          total_contacted: { $sum: 1 },
          rescued_count: {
            $sum: { $cond: [{ $eq: ['$status', 'RESCUED'] }, 1, 0] },
          },
          rto_count: {
            $sum: { $cond: [{ $eq: ['$status', 'RTO'] }, 1, 0] },
          },
          opted_out_count: {
            $sum: { $cond: [{ $eq: ['$status', 'OPTED_OUT'] }, 1, 0] },
          },
          human_takeover_count: {
            $sum: { $cond: [{ $eq: ['$status', 'HUMAN_TAKEOVER'] }, 1, 0] },
          },
          open_count: {
            $sum: { $cond: [{ $eq: ['$status', 'OPEN'] }, 1, 0] },
          },
          avg_resolution_minutes: { $avg: '$resolution_minutes' },
          total_ai_cost_inr: { $sum: '$token_cost_inr' },
        },
      },
    ]);

    const total = summary?.total_contacted || 0;
    const rescued = summary?.rescued_count || 0;
    const rto = summary?.rto_count || 0;
    const resolved = rescued + rto;
    const totalCost = Number((summary?.total_ai_cost_inr || 0).toFixed(4));

    return res.json({
      total_contacted: total,
      open_count: summary?.open_count || 0,
      resolved_count: resolved,
      rescued_count: rescued,
      rto_count: rto,
      opted_out_count: summary?.opted_out_count || 0,
      human_takeover_count: summary?.human_takeover_count || 0,
      rescued_rate_pct: total > 0 ? Number(((rescued / total) * 100).toFixed(1)) : 0,
      rto_rate_pct: total > 0 ? Number(((rto / total) * 100).toFixed(1)) : 0,
      avg_resolution_minutes:
        summary?.avg_resolution_minutes != null
          ? Number(summary.avg_resolution_minutes.toFixed(1))
          : 0,
      total_ai_cost_inr: totalCost,
      cost_per_rescued_inr: rescued > 0 ? Number((totalCost / rescued).toFixed(2)) : 0,
      estimated_savings_inr: rescued * RTO_SAVINGS_PER_RESCUE_INR,
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/ops/cases
 * Filters: ?status=OPEN|RESCUED|RTO|OPTED_OUT|HUMAN_TAKEOVER
 *          ?language=en|hi|hinglish|ta
 *          ?search=<awb_or_reason>
 */
router.get('/cases', async (req, res, next) => {
  try {
    const filter = {};
    const { status, language, search } = req.query;

    if (typeof status === 'string' && CASE_STATUSES.includes(status.toUpperCase())) {
      filter.status = status.toUpperCase();
    }

    if (typeof language === 'string' && ALLOWED_LANGUAGES.includes(language.toLowerCase())) {
      filter.language = language.toLowerCase();
    }

    if (typeof search === 'string' && search.trim()) {
      const regex = new RegExp(escapeRegex(search.trim().slice(0, 64)), 'i');
      filter.$or = [{ awb: regex }, { reason_code: regex }, { brand_id: regex }];
    }

    const docs = await ShipmentCase.find(filter)
      .sort({ updatedAt: -1 })
      .limit(150)
      .lean();

    const cases = docs.map((doc) => {
      const messages = Array.isArray(doc.messages) ? doc.messages : [];
      const timeline = Array.isArray(doc.timeline) ? doc.timeline : [];
      const last = messages.length > 0 ? messages[messages.length - 1] : null;

      return {
        _id: String(doc._id),
        awb: doc.awb,
        brand_id: doc.brand_id,
        reason_code: doc.reason_code,
        language: doc.language,
        status: doc.status,
        reminder_sent: Boolean(doc.reminder_sent),
        token_cost_inr: doc.token_cost_inr || 0,
        message_count: messages.length,
        timeline_count: timeline.length,
        latest_message: last
          ? {
              sender: last.sender,
              text: last.text,
              timestamp: last.timestamp,
            }
          : null,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    });

    return res.json({ cases, total: cases.length });
  } catch (err) {
    return next(err);
  }
});

/**
 * GET /api/ops/cases/:id
 * Returns the full ShipmentCase (excluding tms_api_key) with messages and timeline.
 */
router.get('/cases/:id', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid case id format.' });
    }

    const caseDoc = await ShipmentCase.findById(id);
    if (!caseDoc) {
      return res.status(404).json({ error: `Case not found: ${id}` });
    }

    return res.json(caseDoc.toJSON());
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/ops/cases/:id/takeover
 * Body: { "enabled": boolean }
 * Toggles case status between HUMAN_TAKEOVER and OPEN so AI pauses when a human owns the chat.
 */
router.post('/cases/:id/takeover', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { enabled } = req.body || {};

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid case id format.' });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'Field "enabled" must be a boolean.' });
    }

    const caseDoc = await ShipmentCase.findById(id);
    if (!caseDoc) {
      return res.status(404).json({ error: `Case not found: ${id}` });
    }

    if (caseDoc.status === 'OPTED_OUT') {
      return res.status(409).json({
        error: 'Customer opted out (STOP). Case cannot be reopened for messaging.',
      });
    }

    const previousStatus = caseDoc.status;
    const nextStatus = enabled ? 'HUMAN_TAKEOVER' : 'OPEN';
    caseDoc.status = nextStatus;
    caseDoc.timeline.push({
      event_type: 'HUMAN_TAKEOVER_TOGGLED',
      details: { enabled, previous_status: previousStatus, next_status: nextStatus },
      timestamp: new Date(),
    });

    await caseDoc.save();
    return res.json(caseDoc.toJSON());
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/ops/cases/:id/human-reply
 * Body: { "text": string }
 * Sends a manual ops agent message into the conversation and logs it to timeline.
 */
router.post('/cases/:id/human-reply', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { text } = req.body || {};

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid case id format.' });
    }
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Field "text" must be a non-empty string.' });
    }

    const caseDoc = await ShipmentCase.findById(id);
    if (!caseDoc) {
      return res.status(404).json({ error: `Case not found: ${id}` });
    }
    if (caseDoc.status === 'OPTED_OUT') {
      return res.status(409).json({
        error: 'Customer opted out (STOP). Outbound replies are permanently blocked.',
      });
    }

    const cleanText = text.trim();
    const maskedText = maskPII(cleanText);
    const now = new Date();

    caseDoc.messages.push({
      sender: 'human_ops',
      text: cleanText,
      masked_text: maskedText,
      timestamp: now,
    });
    caseDoc.timeline.push({
      event_type: 'HUMAN_REPLY_SENT',
      details: { masked_text: maskedText },
      timestamp: now,
    });

    await caseDoc.save();
    return res.json(caseDoc.toJSON());
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/ops/cases/:id/close
 * Body: { "reason"?, "outcome"? } where outcome is "RESCUED" | "RTO".
 * Lets a Human Ops Agent manually close a thread. A case resolved via HUMAN_TAKEOVER
 * defaults to RESCUED; otherwise it defaults to RTO. Logs a CASE_CLOSED_BY_OPS event.
 */
router.post('/cases/:id/close', async (req, res, next) => {
  try {
    const { id } = req.params;
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? maskPII(req.body.reason.trim().slice(0, 200))
        : 'Closed manually by ops agent (RTO)';

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid case id format.' });
    }

    const caseDoc = await ShipmentCase.findById(id);
    if (!caseDoc) {
      return res.status(404).json({ error: `Case not found: ${id}` });
    }

    if (['RESCUED', 'RTO', 'OPTED_OUT'].includes(caseDoc.status)) {
      return res.status(409).json({
        error: `Case is already ${caseDoc.status} and cannot be closed again.`,
      });
    }

    const requestedOutcome =
      typeof req.body?.outcome === 'string' ? req.body.outcome.toUpperCase() : '';
    if (requestedOutcome && !['RESCUED', 'RTO'].includes(requestedOutcome)) {
      return res.status(400).json({ error: 'Field "outcome" must be "RESCUED" or "RTO".' });
    }

    const previousStatus = caseDoc.status;
    // A thread resolved via Human Takeover counts as rescued unless ops explicitly
    // requests RTO (e.g. the customer refused).
    const nextStatus =
      requestedOutcome || (previousStatus === 'HUMAN_TAKEOVER' ? 'RESCUED' : 'RTO');
    caseDoc.status = nextStatus;
    caseDoc.timeline.push({
      event_type: 'CASE_CLOSED_BY_OPS',
      details: { previous_status: previousStatus, outcome: nextStatus, reason },
      timestamp: new Date(),
    });

    await caseDoc.save();
    return res.json(caseDoc.toJSON());
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/ops/cases/:id/reminder
 * Triggers the capped 1-time polite reminder if the customer has not replied yet.
 */
router.post('/cases/:id/reminder', async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid case id format.' });
    }

    const result = await sendReminderIfIdle(id);
    if (!result.sent) {
      return res.status(409).json({ error: result.reason, sent: false });
    }

    const updated = await ShipmentCase.findById(id);
    return res.json({ sent: true, message: result.message, case: updated.toJSON() });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/ops/simulate-ndr
 * Body: { "reason_code"?, "language"?, "customer_name"?, "tms_api_key"? }
 * Creates a live NDR in the Dellivery TMS sandbox and immediately initializes
 * a ShipmentCase with its proactive opening WhatsApp message.
 */
router.post('/simulate-ndr', async (req, res, next) => {
  try {
    const body = req.body || {};
    const reasonCode = normalizeReasonCode(body.reason_code);
    const language = normalizeLanguage(body.language);
    const customerName =
      typeof body.customer_name === 'string' && body.customer_name.trim()
        ? body.customer_name.trim().slice(0, 60)
        : 'Demo Shopper';

    const apiKey = await resolveDemoTmsKey(body.tms_api_key);
    const createdNdr = await tmsClient.createSandboxNdr(apiKey, {
      reason_code: reasonCode,
      language,
      customer_name: customerName,
    });

    const awb = extractAwb(createdNdr);
    if (!awb) {
      throw new Error(`Sandbox NDR created without an AWB: ${JSON.stringify(createdNdr)}`);
    }

    const brandId = String(createdNdr?.brand || createdNdr?.ndr?.brand || 'Bewakoof').trim();

    const caseDoc = new ShipmentCase({
      awb,
      tms_api_key: apiKey,
      brand_id: brandId,
      reason_code: reasonCode,
      language,
      status: 'OPEN',
      messages: [],
      timeline: [
        {
          event_type: 'NDR_FETCHED',
          details: {
            source: 'tms_sandbox_simulator',
            reason_code: reasonCode,
            language,
            tms_key_fp: fingerprintKey(apiKey),
          },
          timestamp: new Date(),
        },
      ],
      reminder_sent: false,
      token_cost_inr: 0,
    });

    const openingText = generateOpeningMessage(caseDoc);
    caseDoc.messages.push({
      sender: 'agent',
      text: openingText,
      masked_text: maskPII(openingText),
      timestamp: new Date(),
    });
    caseDoc.timeline.push({
      event_type: 'OUTREACH_SENT',
      details: { reason_code: reasonCode, language },
      timestamp: new Date(),
    });

    await caseDoc.save();

    return res.status(201).json({
      conversation_id: String(caseDoc._id),
      awb,
      messages: [{ text: openingText }],
      case: caseDoc.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
