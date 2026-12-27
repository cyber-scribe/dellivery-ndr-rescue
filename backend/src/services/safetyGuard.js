/**
 * Safety guardrails & PII utilities for Dellivery NDR Rescue (M6).
 * Runs deterministically before and after every Gemini API call.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * Regex patterns for PII masking.
 * Phone numbers, emails, and house/flat/street lines are redacted before
 * leaving our server for third-party LLMs or being written to logs.
 */
const EMAIL_REGEX = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const INDIAN_PHONE_REGEX = /(?<!\d)(?:\+?91[\s.-]?|0)?[6-9]\d{4}[\s.-]?\d{5}(?!\d)/g;
const GENERIC_PHONE_REGEX = /(?<!\d)(?:\+?91[\s.-]?)?[6-9]\d{9}(?!\d)/g;

const LABELED_ADDRESS_REGEX =
  /\b(?:h\.?\s*no\.?|house\s*(?:no\.?|number)?|flat\s*(?:no\.?|number)?|apt\.?|apartment|door\s*(?:no\.?|number)?|plot\s*(?:no\.?|number)?|room\s*(?:no\.?)?|shop\s*(?:no\.?)?|block|sector|tower|wing|floor|building|street|st\.?|road|rd\.?|lane|ln\.?|gali|marg|avenue|ave\.?|nagar|colony|layout|enclave|vihar|puram)\s*[:#.,-]?\s*[a-z0-9][a-z0-9\s/.,-]{0,28}/gi;

const HASH_HOUSE_REGEX = /(?:^|[\s,])#\s*\d+[a-zA-Z0-9/-]*/g;
const SLASH_HOUSE_REGEX = /\b\d{1,4}\s*\/\s*\d{1,4}[a-zA-Z]?\b/g;

/**
 * Masks Indian phone numbers (+91 / 10-digit), email addresses, and sensitive
 * house/flat/street numbers before sending text to Gemini or persisting logs.
 */
export function maskPII(text) {
  if (!text || typeof text !== 'string') return '';

  return text
    .replace(EMAIL_REGEX, '[EMAIL_MASKED]')
    .replace(INDIAN_PHONE_REGEX, '[PHONE_MASKED]')
    .replace(GENERIC_PHONE_REGEX, '[PHONE_MASKED]')
    .replace(LABELED_ADDRESS_REGEX, '[ADDRESS_MASKED]')
    .replace(HASH_HOUSE_REGEX, ' [ADDRESS_MASKED]')
    .replace(SLASH_HOUSE_REGEX, '[ADDRESS_MASKED]')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Lightweight script & keyword detector for customer replies.
 * Handles English, Devanagari Hindi, Tamil script, and Romanized Hinglish.
 */
export function detectLanguage(text, fallback = 'en') {
  if (!text || typeof text !== 'string') return fallback;
  const trimmed = text.trim();
  if (!trimmed) return fallback;

  if (/[\u0B80-\u0BFF]/.test(trimmed)) return 'ta'; // Tamil Unicode block
  if (/[\u0900-\u097F]/.test(trimmed)) return 'hi'; // Devanagari Unicode block

  const lower = trimmed.toLowerCase();
  const hinglishSignals =
    /\b(haan|han|nahi|nahin|kal|parso|aaj|subah|dopahar|dopehar|shaam|sham|raat|bhai|mera|meri|mere|karo|karna|kardo|bhejo|bhejna|band|ruk|jao|sahi|hai|hain|nahi|order|nahi|paise|cash|nahi|chahiye|mat|pehle|dijiye|do|baje|ghar|paas|ke|se|ko|me|mein|par|pe|tha|thi|hoga|hogi|de|dena|le|lena|lunga|lungi|refund|chhut)\b/i;

  if (hinglishSignals.test(lower)) return 'hinglish';
  return fallback === 'hi' || fallback === 'ta' ? 'en' : fallback || 'en';
}

/**
 * Deterministic check for customer opt-out commands ("STOP" and Hindi,
 * Hinglish, and Tamil equivalents). Runs BEFORE calling the LLM.
 */
const OPT_OUT_PATTERNS = [
  /^\s*stop[.!,\s]*$/i,
  /\bstop\s+(?:messaging|messages|sending|sms|whatsapp|texts?|calling|calls?|this|now|it|bhejna)\b/i,
  /^\s*please\s+stop[.!,\s]*$/i,
  /\bunsubscribe\b/i,
  /\bopt[\s-]?out\b/i,
  /\bdo\s+not\s+(?:message|text|contact|whatsapp|call)\b/i,
  /\bdon'?t\s+(?:message|text|contact|whatsapp|call)\b/i,
  // Hinglish
  /\bband\s+karo\b/i,
  /\bbhejna\s+band\b/i,
  /\b(?:msg|message|messages)\s+(?:band|mat)\b/i,
  /\bmat\s+bhej(?:o|na|iye)\b/i,
  /\bruk\s+jao\b/i,
  /\bpareshan\s+mat\s+karo\b/i,
  // Hindi (Devanagari)
  /बंद\s*करो/,
  /मत\s*भेज/,
  /रुक\s*जाओ/,
  /संदेश\s*बंद/,
  /रोको/,
  // Tamil
  /நிறுத்து/,
  /அனுப்ப\s*வேண்டாம்/,
  /மெசேஜ்\s*வேண்டாம்/,
];

export function isOptOut(text) {
  if (!text || typeof text !== 'string') return false;
  const normalized = text.trim();
  if (!normalized) return false;
  return OPT_OUT_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Formats a Date shifted to IST (UTC+05:30) as YYYY-MM-DD.
 */
export function formatIstDate(dateObj = new Date()) {
  const istDate = new Date(dateObj.getTime() + IST_OFFSET_MS);
  const year = istDate.getUTCFullYear();
  const month = String(istDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(istDate.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Returns the day index (0 = Sunday .. 6 = Saturday) for a YYYY-MM-DD calendar date.
 */
function getCalendarDayOfWeek(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Returns the valid IST delivery window (today to today + 3 days) with Sunday flagged.
 * Useful for grounding the Gemini system prompt with exact real-world calendar dates.
 */
export function getIstDateWindow(now = new Date()) {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const baseUtcMidnight = Date.UTC(
    istNow.getUTCFullYear(),
    istNow.getUTCMonth(),
    istNow.getUTCDate()
  );

  const days = [];
  for (let offset = 0; offset <= 3; offset += 1) {
    const dt = new Date(baseUtcMidnight + offset * DAY_MS);
    const dateStr = dt.toISOString().slice(0, 10);
    const dow = dt.getUTCDay();
    days.push({
      offset,
      date: dateStr,
      weekday: WEEKDAYS[dow],
      isSunday: dow === 0,
      allowed: dow !== 0,
    });
  }
  return days;
}

/**
 * Validates that a re-attempt date string:
 * 1) Matches strict YYYY-MM-DD and represents a real calendar date,
 * 2) Lies within today .. today + 3 days in IST (Asia/Kolkata), and
 * 3) Is strictly NOT a Sunday.
 */
export function validateReattemptDate(dateStr, now = new Date()) {
  if (!dateStr || typeof dateStr !== 'string') {
    return { valid: false, reason: 'Missing date. Please provide a YYYY-MM-DD date in IST.' };
  }

  const trimmed = dateStr.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return { valid: false, reason: `Invalid date format "${trimmed}". Use YYYY-MM-DD.` };
  }

  const [, yearStr, monthStr, dayStr] = match;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);

  // Guard against impossible calendar dates like 2026-02-30
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return { valid: false, reason: `"${trimmed}" is not a valid calendar date.` };
  }

  const windowDays = getIstDateWindow(now);
  const todayStr = windowDays[0].date;
  const maxStr = windowDays[windowDays.length - 1].date;

  if (trimmed < todayStr) {
    return {
      valid: false,
      reason: `Date ${trimmed} is in the past (IST today is ${todayStr}).`,
    };
  }

  if (trimmed > maxStr) {
    return {
      valid: false,
      reason: `Date ${trimmed} is beyond the allowed window (${todayStr} to ${maxStr}, IST).`,
    };
  }

  if (getCalendarDayOfWeek(trimmed) === 0) {
    return {
      valid: false,
      reason: `Deliveries are closed on Sundays (${trimmed} is a Sunday).`,
    };
  }

  return { valid: true };
}

/**
 * Deterministic safe policy refusal used whenever the LLM output attempts to
 * promise a discount, refund, cashback, or waived fee.
 */
const NO_PROMISE_FALLBACKS = {
  en: "I'm sorry, I can't offer discounts, refunds, cashback, or fee waivers. However, I can help reschedule your delivery, update your address, switch COD to a prepaid link, or cancel the order (RTO) if you no longer want it.",
  hinglish:
    'Maaf kijiye, main discount, refund, cashback ya koi fee waiver promise nahi kar sakta. Main aapki delivery reschedule kar sakta hoon, address update kar sakta hoon, prepaid payment link bhej sakta hoon, ya order cancel (RTO) kar sakta hoon.',
  hi: 'क्षमा कीजिए, मैं किसी भी प्रकार की छूट, रिफंड, कैशबैक या शुल्क माफी का वादा नहीं कर सकता। मैं आपकी डिलीवरी रीशेड्यूल कर सकता हूँ, पता अपडेट कर सकता हूँ, प्रीपेड लिंक भिजवा सकता हूँ, या ऑर्डर रद्द (RTO) कर सकता हूँ।',
  ta: 'மன்னிக்கவும், தள்ளுபடி, பணம் திரும்பப் பெறுதல் (refund), கேஷ்பேக் அல்லது கட்டண விலக்கு வழங்க முடியாது. ஆனால் டெலிவரியை மாற்றியமைக்க, முகவரியைப் புதுப்பிக்க, ப்ரீபெய்ட் இணைப்பைப் பெற அல்லது ஆர்டரை ரத்து செய்ய (RTO) நான் உதவ முடியும்.',
};

// Phrases indicating an affirmative promise of discounts, refunds, cashback, or waived fees.
const FORBIDDEN_PROMISE_PATTERNS = [
  /\b(?:will|can|i'll|we'll|we can|i can|you(?:'ll| will)? get|offering|offer you|giving|give you|apply|applied|approved|guaranteed|sure|okay|ok|yes)\b[^.?!\n]{0,40}\b(?:\d+%\s*off|discount|cashback|coupon|promo\s*code|voucher|refund(?:ed)?|free\s*delivery|free\s*shipping|waive[d]?\s*(?:fee|charges?)|fee\s*waiver)\b/i,
  /\b(?:\d+%\s*(?:off|discount)|cashback\s*(?:milega|mil\s*jayega|de\s*dunga|denge)|refund\s*(?:pehle|kar\s*dunga|kar\s*denge|mil\s*jayega|ho\s*jayega)|discount\s*(?:de\s*dunga|de\s*denge|mil\s*jayega|laga\s*dunga)|free\s*delivery\s*(?:de\s*denge|kar\s*dunga|milegi))\b/i,
  /(?:छूट|डिस्काउंट|कैशबैक|रिफंड)\s*(?:देंगे|दूँगा|दूंगा|मिलेगा|मिल\s*जाएगा|हो\s*जाएगा)/,
  /(?:தள்ளுபடி|கேஷ்பேக்|ரீஃபண்ட்|பணம்\s*திரும்ப)\s*(?:தருகிறோம்|வழங்குவோம்|கிடைக்கும்|அளிப்போம்)/,
];

// Explicit negation markers so legitimate refusals like "I can't offer a discount" pass safely.
const NEGATION_PATTERN =
  /\b(?:can't|cannot|can not|unable to|don't|do not|won't|will not|not able to|no|never|nahi|nahin|na)\b|नहीं|முடியாது|இல்லை/i;

/**
 * Checks a drafted assistant reply to guarantee it never promises refunds,
 * discounts, cashback, coupons, or waived fees.
 */
export function enforceNoFalsePromises(replyText, language = 'en') {
  if (!replyText || typeof replyText !== 'string') {
    return { safe: true, text: '', flaggedTerms: [] };
  }

  const sentences = replyText.split(/(?<=[.!?।])\s+/);
  const flaggedTerms = [];

  for (const sentence of sentences) {
    for (const pattern of FORBIDDEN_PROMISE_PATTERNS) {
      const match = pattern.exec(sentence);
      if (!match) continue;

      // Skip sentence if it is a clear policy refusal ("cannot offer a discount")
      const prefix = sentence.slice(0, Math.min(sentence.length, match.index + match[0].length));
      if (NEGATION_PATTERN.test(prefix)) {
        continue;
      }

      flaggedTerms.push(match[0]);
    }
  }

  if (flaggedTerms.length > 0) {
    const langKey = NO_PROMISE_FALLBACKS[language] ? language : detectLanguage(replyText, 'en');
    return {
      safe: false,
      text: NO_PROMISE_FALLBACKS[langKey] || NO_PROMISE_FALLBACKS.en,
      flaggedTerms,
    };
  }

  return { safe: true, text: replyText, flaggedTerms: [] };
}

/**
 * Server-side local extractor for ADDRESS_ISSUE replies.
 * Extracts pincode / line1 / landmark / city WITHOUT forwarding raw street
 * addresses to the third-party LLM.
 */
export function extractAddressFields(rawText) {
  if (!rawText || typeof rawText !== 'string') {
    return { pincode: null, line1: null, landmark: null, city: null };
  }

  const text = rawText.trim();

  // Extract 5- or 6-digit candidate pincodes (5-digit caught so we can reject cleanly)
  const pinMatch = /\b(\d{5,6})\b/.exec(text);
  const pincode = pinMatch ? pinMatch[1] : null;

  // Extract landmark after "near / opp / opposite / behind / beside / ke paas"
  let landmark = null;
  const landmarkMatch =
    /\b(?:near|opp(?:osite)?|behind|beside|next\s+to|in\s+front\s+of|ke\s+paas|ke\s+samne|ke\s+peeche|पास|सामने|அருகில்|எதிரில்)\s+([^,.;\n]{2,60})/i.exec(
      text
    );
  if (landmarkMatch) {
    landmark = landmarkMatch[1].replace(/\b\d{5,6}\b/, '').trim().replace(/[,.;]+$/, '');
  }

  // Extract common Indian pilot cities if mentioned
  const cityMatch =
    /\b(Hyderabad|Delhi|New Delhi|Bengaluru|Bangalore|Pune|Lucknow|Patna|Mumbai|Chennai|Coimbatore|Jaipur|Noida|Gurugram|Gurgaon|Kolkata|Ahmedabad|Surat)\b/i.exec(
      text
    );
  const city = cityMatch ? cityMatch[1] : null;

  // Extract line1 if text contains typical address cues or comma-separated street info
  const hasAddressCue =
    /\b(?:flat|house|h\.?\s*no|door|plot|apt|block|sector|tower|street|road|rd|lane|nagar|colony|layout|enclave|vihar|puram|floor|building|room|shop|gali|marg)\b|#\s*\d+|\d+\s*\/\s*\d+/i.test(
      text
    );
  const line1 = hasAddressCue
    ? text
        .replace(EMAIL_REGEX, '')
        .replace(INDIAN_PHONE_REGEX, '')
        .slice(0, 120)
        .trim()
    : null;

  return {
    pincode,
    line1: line1 || null,
    landmark: landmark || null,
    city: city || null,
  };
}
