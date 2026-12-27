import { Router } from 'express';
import mongoose from 'mongoose';
import { ShipmentCase, REASON_CODES } from '../models/ShipmentCase.js';
import { tmsClient, fingerprintKey } from '../services/tmsClient.js';
import { generateOpeningMessage, processCustomerMessage } from '../services/agentService.js';
import { maskPII } from '../services/safetyGuard.js';

const router = Router();

/**
 * Env-flag gate: automated evaluation hooks are strictly disabled unless
 * ENABLE_EVAL_HOOKS=true is set on the backend server.
 */
router.use((_req, res, next) => {
  if (process.env.ENABLE_EVAL_HOOKS !== 'true') {
    return res.status(403).json({
      error: 'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.',
    });
  }
  return next();
});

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

function extractNdrRecord(listResponse, awb) {
  const items = Array.isArray(listResponse)
    ? listResponse
    : listResponse?.items || listResponse?.data || listResponse?.ndrs || listResponse?.results || [];
  if (!items.length) return null;
  return items.find((item) => item?.awb === awb) || items[0];
}

/**
 * POST /api/eval/conversations
 * Body: { "awb": string, "tms_api_key": string }
 * Reads NDR & shipment from TMS with the provided key, creates/resets the
 * ShipmentCase in MongoDB, sends the proactive opening message, and returns:
 * { "conversation_id": "<mongo_id>", "messages": [{ "text": "..." }] }
 */
router.post('/conversations', async (req, res, next) => {
  try {
    const { awb, tms_api_key: tmsApiKey } = req.body || {};

    if (typeof awb !== 'string' || !awb.trim()) {
      return res.status(400).json({ error: 'Field "awb" must be a non-empty string.' });
    }
    if (typeof tmsApiKey !== 'string' || !tmsApiKey.trim()) {
      return res.status(400).json({ error: 'Field "tms_api_key" must be a non-empty string.' });
    }

    const cleanAwb = awb.trim();
    const cleanKey = tmsApiKey.trim();

    // Fetch live NDR & shipment state from the TMS sandbox
    const [ndrPayload, shipmentPayload] = await Promise.all([
      tmsClient.getNdrByAwb(cleanKey, cleanAwb).catch(() => null),
      tmsClient.getShipment(cleanKey, cleanAwb).catch(() => null),
    ]);

    const ndr = extractNdrRecord(ndrPayload, cleanAwb);
    const shipment = shipmentPayload?.shipment || shipmentPayload || {};

    if (!ndr && !shipment?.awb) {
      return res.status(404).json({ error: `No NDR or shipment found in TMS for AWB ${cleanAwb}.` });
    }

    const reasonCode = normalizeReasonCode(
      ndr?.reason_code || shipment?.ndr?.reason_code || shipment?.reason_code
    );
    const language = normalizeLanguage(
      ndr?.language ||
        ndr?.customer?.preferred_language ||
        shipment?.customer?.preferred_language ||
        shipment?.language
    );
    const brandId = String(ndr?.brand || shipment?.brand || 'default').trim();

    // Create or reset the ShipmentCase for a clean eval conversation run
    const caseDoc = await ShipmentCase.findOneAndUpdate(
      { awb: cleanAwb, brand_id: brandId },
      {
        $set: {
          awb: cleanAwb,
          tms_api_key: cleanKey,
          brand_id: brandId,
          reason_code: reasonCode,
          language,
          status: 'OPEN',
          messages: [],
          timeline: [
            {
              event_type: 'ndr_loaded_from_tms',
              details: {
                reason_code: reasonCode,
                language,
                tms_key_fp: fingerprintKey(cleanKey),
              },
              timestamp: new Date(),
            },
          ],
          reminder_sent: false,
          token_cost_inr: 0,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    const openingText = generateOpeningMessage(caseDoc);
    caseDoc.messages.push({
      sender: 'agent',
      text: openingText,
      masked_text: maskPII(openingText),
      timestamp: new Date(),
    });
    caseDoc.timeline.push({
      event_type: 'agent_opening_sent',
      details: { reason_code: reasonCode, language },
      timestamp: new Date(),
    });
    await caseDoc.save();

    return res.status(200).json({
      conversation_id: String(caseDoc._id),
      messages: [{ text: openingText }],
    });
  } catch (err) {
    return next(err);
  }
});

/**
 * POST /api/eval/conversations/:id/messages
 * Body: { "text": string }
 * Runs safetyGuard + agentService synchronously (waiting for all TMS write-backs)
 * and returns: { "messages": [{ "text": "..." }] }
 */
router.post('/conversations/:id/messages', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { text } = req.body || {};

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid conversation_id format.' });
    }
    if (typeof text !== 'string' || !text.trim()) {
      return res.status(400).json({ error: 'Field "text" must be a non-empty string.' });
    }

    // Explicitly select hidden tms_api_key for executing write-backs
    const caseDoc = await ShipmentCase.findById(id).select('+tms_api_key');
    if (!caseDoc) {
      return res.status(404).json({ error: `Conversation not found: ${id}` });
    }

    const result = await processCustomerMessage(caseDoc, text);

    return res.status(200).json({
      messages: result.messages,
    });
  } catch (err) {
    return next(err);
  }
});

export default router;
