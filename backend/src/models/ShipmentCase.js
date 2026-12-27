import mongoose from 'mongoose';

const { Schema } = mongoose;

const CASE_STATUSES = [
  'OPEN',
  'RESCUED',
  'RTO',
  'OPTED_OUT',
  'HUMAN_TAKEOVER',
];

const REASON_CODES = [
  'CUSTOMER_NOT_REACHABLE',
  'ADDRESS_ISSUE',
  'FUTURE_DELIVERY_REQUESTED',
  'CUSTOMER_REFUSED',
  'COD_NOT_READY',
];

const MESSAGE_SENDERS = ['customer', 'agent', 'human_ops', 'system'];

const MessageSchema = new Schema(
  {
    sender: {
      type: String,
      enum: MESSAGE_SENDERS,
      required: true,
    },
    text: {
      type: String,
      required: true,
      trim: true,
    },
    // PII-redacted version used in third-party LLM prompts and audit logs
    masked_text: {
      type: String,
      required: true,
      trim: true,
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: true }
);

const TimelineEventSchema = new Schema(
  {
    event_type: {
      type: String,
      required: true,
      trim: true,
    },
    details: {
      type: Schema.Types.Mixed,
      default: {},
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
  },
  { _id: false }
);

const ShipmentCaseSchema = new Schema(
  {
    awb: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    // Excluded from default queries and JSON serialization so tenant API keys
    // are never accidentally exposed in API responses or logs.
    tms_api_key: {
      type: String,
      required: true,
      select: false,
    },
    brand_id: {
      type: String,
      required: true,
      trim: true,
      default: 'default',
      index: true,
    },
    reason_code: {
      type: String,
      enum: REASON_CODES,
      required: true,
      index: true,
    },
    language: {
      type: String,
      enum: ['en', 'hinglish', 'hi', 'ta'],
      default: 'en',
      index: true,
    },
    status: {
      type: String,
      enum: CASE_STATUSES,
      default: 'OPEN',
      index: true,
    },
    messages: {
      type: [MessageSchema],
      default: [],
    },
    timeline: {
      type: [TimelineEventSchema],
      default: [],
    },
    // Hard cap: at most one follow-up reminder is ever sent to a non-responder
    reminder_sent: {
      type: Boolean,
      default: false,
    },
    token_cost_inr: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_doc, ret) {
        delete ret.tms_api_key;
        return ret;
      },
    },
    toObject: {
      transform(_doc, ret) {
        delete ret.tms_api_key;
        return ret;
      },
    },
  }
);

// Prevent duplicate open cases for the same AWB + tenant brand
ShipmentCaseSchema.index({ awb: 1, brand_id: 1 });

export const ShipmentCase =
  mongoose.models.ShipmentCase ||
  mongoose.model('ShipmentCase', ShipmentCaseSchema);

export { CASE_STATUSES, REASON_CODES, MESSAGE_SENDERS };
