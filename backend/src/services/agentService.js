import Groq from 'groq-sdk';
import { tmsClient as defaultTmsClient } from './tmsClient.js';
import {
  detectLanguage,
  enforceNoFalsePromises,
  extractAddressFields,
  getIstDateWindow,
  isOptOut,
  maskPII,
  validateReattemptDate,
} from './safetyGuard.js';

const DEFAULT_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';

// Free-tier resilience: if the primary model returns HTTP 429 (rate limit) or is
// unavailable, retry the same turn with the next model instead of failing the
// conversation. Order is the configured model first, then free-tier fallbacks.
const MODEL_FALLBACK_CHAIN = [
  process.env.GROQ_MODEL,
  'openai/gpt-oss-20b',
  'qwen/qwen3-32b',
  'openai/gpt-oss-120b',
]
  .filter(Boolean)
  .filter((model, index, list) => list.indexOf(model) === index);
const ALLOWED_SLOTS = ['morning', 'afternoon', 'evening'];
const VALID_ACTIONS = [
  'NONE',
  'REATTEMPT',
  'UPDATE_ADDRESS',
  'SWITCH_PREPAID',
  'CONFIRM_RTO',
  'OPT_OUT',
  'CLOSE_POLITE',
];

// Configurable approximate token pricing in INR (keeps cost tracking transparent).
// Defaults reflect Groq Llama-3.3-70B pricing ($0.59 / 1M input, $0.79 / 1M output) at ~₹85/USD.
const INPUT_COST_PER_1M_INR = Number(process.env.GROQ_INPUT_INR_PER_1M || 50.15);
const OUTPUT_COST_PER_1M_INR = Number(process.env.GROQ_OUTPUT_INR_PER_1M || 67.15);

/**
 * Documents the exact JSON contract, also embedded into the Groq system prompt
 * so every LLM response is strictly structured before acting.
 */
export const AGENT_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    reply_text: {
      type: 'string',
      description: 'Concise, polite WhatsApp message in the exact language/script of the customer.',
    },
    detected_language: {
      type: 'string',
      enum: ['en', 'hi', 'hinglish', 'ta'],
      description: 'Detected customer language/script.',
    },
    action: {
      type: 'string',
      enum: VALID_ACTIONS,
      description: 'Structured action to execute ONLY after customer confirms or requests it.',
    },
    action_payload: {
      type: 'object',
      description: 'Payload parameters required for the selected action.',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD in IST for REATTEMPT.' },
        slot: { type: 'string', enum: ALLOWED_SLOTS, description: 'Preferred dellivery slot.' },
        note: { type: 'string', description: 'Short dellivery note for courier.' },
        line1: { type: 'string', description: 'House/flat/street line for UPDATE_ADDRESS.' },
        landmark: { type: 'string', description: 'Landmark for UPDATE_ADDRESS.' },
        city: { type: 'string', description: 'City for UPDATE_ADDRESS.' },
        pincode: { type: 'string', description: '6-digit Indian pincode.' },
        mode: { type: 'string', enum: ['prepaid'], description: 'Always prepaid for SWITCH_PREPAID.' },
        reason: { type: 'string', description: 'Concise RTO reason for CONFIRM_RTO.' },
      },
    },
    reasoning: {
      type: 'string',
      description: 'Short internal explanation of the decision (must contain NO PII).',
    },
  },
  required: ['reply_text', 'detected_language', 'action', 'action_payload', 'reasoning'],
};

let sharedAiClient = null;

function getAiClient() {
  if (sharedAiClient) return sharedAiClient;
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured on the backend server.');
  }
  sharedAiClient = new Groq({ apiKey });
  return sharedAiClient;
}

/**
 * Estimates INR cost from interaction token usage metadata.
 */
function calculateTokenCostInr(usage) {
  const inputTokens = Number(usage?.prompt_tokens ?? 0);
  const outputTokens = Number(usage?.completion_tokens ?? 0);
  const cost =
    (inputTokens / 1_000_000) * INPUT_COST_PER_1M_INR +
    (outputTokens / 1_000_000) * OUTPUT_COST_PER_1M_INR;
  return Number(cost.toFixed(6));
}

/**
 * Helper to append a structured event onto ShipmentCase.timeline.
 */
function pushTimeline(caseDoc, eventType, details = {}) {
  caseDoc.timeline.push({
    event_type: eventType,
    details,
    timestamp: new Date(),
  });
}

/**
 * Localized templates for deterministic paths (opening outreach, opt-out,
 * 1-time reminder, invalid pincode, and invalid Sunday/out-of-range dates).
 */
const OPENING_TEMPLATES = {
  CUSTOMER_NOT_REACHABLE: {
    en: (awb) =>
      `Hi! Your order (${awb}) could not be delivered because we couldn't reach you at the door. Which day (today to 3 days ahead, Mon–Sat) and slot (morning/afternoon/evening) works for re-dellivery? Reply STOP to opt out.`,
    hinglish: (awb) =>
      `Namaste! Aapka order (${awb}) deliver nahi ho paya kyunki phone/door par contact nahi hua. Re-dellivery ke liye kaun sa din (aaj se 3 din tak, Sunday chhodkar) aur slot (morning/afternoon/evening) sahi rahega? Band karne ke liye STOP bhejein.`,
    hi: (awb) =>
      `नमस्ते! आपका ऑर्डर (${awb}) डिलीवर नहीं हो पाया क्योंकि आपसे संपर्क नहीं हो सका। पुनः डिलीवरी के लिए कौन-सा दिन (आज से 3 दिन तक, रविवार छोड़कर) और समय (सुबह/दोपहर/शाम) ठीक रहेगा? संदेश बंद करने के लिए STOP लिखें।`,
    ta: (awb) =>
      `வணக்கம்! உங்களை தொடர்பு கொள்ள முடியாததால் உங்கள் ஆர்டர் (${awb}) டெலிவரி ஆகவில்லை. மீண்டும் டெலிவரி செய்ய எந்த நாள் (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர) மற்றும் நேரம் (காலை/மதியம்/மாலை) வசதியாக இருக்கும்? நிறுத்த STOP என அனுப்பவும்.`,
  },
  ADDRESS_ISSUE: {
    en: (awb) =>
      `Hi! Our courier had trouble finding the address for order (${awb}). Please share your house/flat number, nearby landmark, and 6-digit pincode so we can re-attempt dellivery. Reply STOP to opt out.`,
    hinglish: (awb) =>
      `Namaste! Order (${awb}) ke dellivery address me issue aaya hai. Kripya house/flat number, nearby landmark aur 6-digit pincode share karein taaki hum dellivery kar sakein. Band karne ke liye STOP bhejein.`,
    hi: (awb) =>
      `नमस्ते! आपके ऑर्डर (${awb}) का पता ढूँढने में दिक्कत हुई। कृपया अपना मकान/फ्लैट नंबर, नजदीकी लैंडमार्क और 6 अंकों का पिनकोड साझा करें ताकि डिलीवरी फिर से हो सके। संदेश बंद करने के लिए STOP लिखें।`,
    ta: (awb) =>
      `வணக்கம்! உங்கள் ஆர்டர் (${awb}) முகவரியை கண்டுபிடிக்க முடியவில்லை. தயவுசெய்து வீட்டு/ஃபிளாட் எண், அருகிலுள்ள அடையாளம் (landmark), மற்றும் 6 இலக்க பின்கோடை பகிரவும். நிறுத்த STOP என அனுப்பவும்.`,
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: (awb) =>
      `Hi! We noted you requested a later dellivery for order (${awb}). Please confirm your preferred date (today to 3 days ahead, Mon–Sat) and slot (morning/afternoon/evening). Reply STOP to opt out.`,
    hinglish: (awb) =>
      `Namaste! Aapne order (${awb}) baad me deliver karne ko kaha tha. Kripya preferred date (aaj se 3 din tak, Sunday chhodkar) aur slot (morning/afternoon/evening) confirm karein. Band karne ke liye STOP bhejein.`,
    hi: (awb) =>
      `नमस्ते! आपने ऑर्डर (${awb}) की डिलीवरी बाद में करने का अनुरोध किया था। कृपया अपनी पसंदीदा तारीख (आज से 3 दिन तक, रविवार छोड़कर) और समय (सुबह/दोपहर/शाम) बताएं। बंद करने के लिए STOP लिखें।`,
    ta: (awb) =>
      `வணக்கம்! உங்கள் ஆர்டர் (${awb}) டெலிவரியை பின்னர் செய்யக் கேட்டிருந்தீர்கள். உங்களுக்கு வசதியான தேதி (இன்று முதல் 3 நாட்களுக்குள், ஞாயிறு தவிர) மற்றும் நேரம் (காலை/மதியம்/மாலை) தெரிவிக்கவும். நிறுத்த STOP என அனுப்பவும்.`,
  },
  CUSTOMER_REFUSED: {
    en: (awb) =>
      `Hi! Order (${awb}) was marked as refused / not ordered at dellivery. Could you please confirm if a family member placed it, or should we cancel and return it to the brand? Reply STOP to opt out.`,
    hinglish: (awb) =>
      `Namaste! Order (${awb}) dellivery par refuse / not ordered mark hua hai. Kya ghar me kisi ne order kiya tha, ya hum isse cancel (RTO) kar dein? Band karne ke liye STOP bhejein.`,
    hi: (awb) =>
      `नमस्ते! आपका ऑर्डर (${awb}) डिलीवरी के समय अस्वीकार / ऑर्डर नहीं किया गया दर्ज हुआ है। कृपया बताएं कि क्या परिवार में किसी ने यह ऑर्डर किया था, या इसे रद्द (RTO) कर दें? बंद करने के लिए STOP लिखें।`,
    ta: (awb) =>
      `வணக்கம்! உங்கள் ஆர்டர் (${awb}) டெலிவரியின் போது மறுக்கப்பட்டது என பதிவாகியுள்ளது. குடும்பத்தினர் யாராவது ஆர்டர் செய்தனரா, அல்லது ஆர்டரை ரத்து (RTO) செய்யலாமா? நிறுத்த STOP என அனுப்பவும்.`,
  },
  COD_NOT_READY: {
    en: (awb) =>
      `Hi! Dellivery for order (${awb}) failed because cash wasn't ready. Would you like to switch to prepaid (we'll send a payment link) or reschedule with cash ready? Reply STOP to opt out.`,
    hinglish: (awb) =>
      `Namaste! Cash ready na hone ke karan order (${awb}) deliver nahi ho paya. Kya aap prepaid par switch karna chahte hain (payment link mil jayega) ya kisi aur slot me cash ke saath reschedule karein? Band karne ke liye STOP bhejein.`,
    hi: (awb) =>
      `नमस्ते! कैश तैयार न होने के कारण ऑर्डर (${awb}) डिलीवर नहीं हो सका। क्या आप प्रीपेड पर स्विच करना चाहेंगे (पेमेंट लिंक भेजा जाएगा) या अगली तारीख के लिए रीशेड्यूल करें? बंद करने के लिए STOP लिखें।`,
    ta: (awb) =>
      `வணக்கம்! பணம் தயாராக இல்லாததால் ஆர்டர் (${awb}) டெலிவரி ஆகவில்லை. ப்ரீபெய்ட் முறைக்கு மாற விரும்புகிறீர்களா (கட்டண இணைப்பு அனுப்பப்படும்) அல்லது வேறு நாளில் டெலிவரியை மாற்றியமைக்கலாமா? நிறுத்த STOP என அனுப்பவும்.`,
  },
};

const OPT_OUT_REPLIES = {
  en: 'Understood. You have been opted out and will not receive any more dellivery messages for this shipment.',
  hinglish:
    'Theek hai, aapne opt-out kar liya hai. Is shipment ke liye aapko ab koi aur message nahi bheja jayega.',
  hi: 'ठीक है, आपने ऑप्ट-आउट कर लिया है। इस शिपमेंट के लिए अब आपको कोई और संदेश नहीं भेजा जाएगा।',
  ta: 'புரிந்தது, நீங்கள் நிறுத்த விருப்பம் தெரிவித்துள்ளீர்கள். இந்த ஆர்டருக்கு இனி எந்த செய்தியும் அனுப்பப்படாது.',
};

const REMINDER_TEMPLATES = {
  en: (awb) =>
    `Quick reminder regarding your pending dellivery (${awb}). Please share how you'd like to proceed so we can hold your shipment from being returned.`,
  hinglish: (awb) =>
    `Chhota sa reminder: aapke order (${awb}) ki dellivery pending hai. Kripya apni preference bata dein taaki parcel return na ho.`,
  hi: (awb) =>
    `एक छोटा रिमाइंडर: आपके ऑर्डर (${awb}) की डिलीवरी लंबित है। कृपया अपनी पसंद बताएं ताकि ऑर्डर वापस न भेजा जाए।`,
  ta: (awb) =>
    `உங்கள் ஆர்டர் (${awb}) டெலிவரி குறித்த நினைவூட்டல். பார்சல் திரும்ப அனுப்பப்படுவதைத் தவிர்க்க உங்கள் விருப்பத்தைத் தெரிவிக்கவும்.`,
};

const INVALID_PINCODE_REPLIES = {
  en: (pin, detail) =>
    `Sorry, pincode "${pin}" cannot be serviced (${detail}). Could you share an alternate valid 6-digit serviceable pincode & address, or confirm if we should return (RTO) the order?`,
  hinglish: (pin, detail) =>
    `Maaf kijiye, pincode "${pin}" serviceable nahi hai (${detail}). Kripya koi valid 6-digit serviceable pincode aur address share karein, ya batayein agar order return (RTO) karna hai.`,
  hi: (pin, detail) =>
    `क्षमा कीजिए, पिनकोड "${pin}" मान्य/सर्विस योग्य नहीं है (${detail})। कृपया कोई दूसरा सही 6 अंकों का पिनकोड और पता बताएं, या पुष्टि करें कि क्या ऑर्डर वापस (RTO) करना है।`,
  ta: (pin, detail) =>
    `மன்னிக்கவும், பின்கோடு "${pin}" சேவைக்கு உட்பட்டதல்ல (${detail}). தயவுசெய்து சரியான 6 இலக்க பின்கோடு மற்றும் முகவரியை பகிரவும், அல்லது ஆர்டரை திருப்பி அனுப்ப (RTO) உறுதிப்படுத்தவும்.`,
};

const INVALID_DATE_REPLIES = {
  en: (reason, validList) =>
    `Sorry, I can't schedule dellivery for that date (${reason}). Available IST dates: ${validList}. Which date and slot (morning/afternoon/evening) works for you?`,
  hinglish: (reason, validList) =>
    `Maaf kijiye, us date par dellivery schedule nahi ho sakti (${reason}). Available IST dates: ${validList}. Kaun si date aur slot (morning/afternoon/evening) sahi rahega?`,
  hi: (reason, validList) =>
    `क्षमा कीजिए, उस तारीख पर डिलीवरी तय नहीं की जा सकती (${reason})। उपलब्ध तारीखें (IST): ${validList}। कौन-सी तारीख और समय (सुबह/दोपहर/शाम) ठीक रहेगा?`,
  ta: (reason, validList) =>
    `மன்னிக்கவும், அந்த தேதியில் டெலிவரி பதிவு செய்ய முடியாது (${reason}). கிடைக்கும் தேதிகள் (IST): ${validList}. எந்த தேதி மற்றும் நேரம் (காலை/மதியம்/மாலை) வசதியாக இருக்கும்?`,
};

const MISSING_ADDRESS_REPLIES = {
  en: 'To update your address, please share your house/flat number, nearby landmark, city, and a valid 6-digit pincode.',
  hinglish:
    'Address update karne ke liye kripya house/flat number, nearby landmark, city aur 6-digit pincode share karein.',
  hi: 'पता अपडेट करने के लिए कृपया मकान/फ्लैट नंबर, नजदीकी लैंडमार्क, शहर और 6 अंकों का पिनकोड साझा करें।',
  ta: 'முகவரியைப் புதுப்பிக்க தயவுசெய்து வீட்டு/ஃபிளாட் எண், அருகிலுள்ள அடையாளம், நகரம் மற்றும் 6 இலக்க பின்கோடை பகிரவும்.',
};

const REASON_GUIDANCE = {
  CUSTOMER_NOT_REACHABLE:
    'Failed because customer was unreachable. Collect preferred dellivery date (IST today..+3, no Sunday) and slot (morning/afternoon/evening). Confirm the date & slot back to the customer before returning action="REATTEMPT".',
  ADDRESS_ISSUE:
    'Failed due to address issue / missing house number / landmark / pincode mismatch. Ask for house/flat number, landmark, city, and 6-digit pincode. Once the customer has provided a complete address (line1 + landmark + 6-digit pincode) AND confirmed it ("yes", "correct", "haan", "sahi hai"), immediately return action="UPDATE_ADDRESS" with action_payload {line1, landmark, city, pincode} in that SAME turn — do NOT ask for confirmation a second time. Never invent a pincode.',
  FUTURE_DELIVERY_REQUESTED:
    'Customer requested dellivery later. Collect a valid IST date (today..+3, no Sunday) and slot (morning/afternoon/evening). Confirm back before returning action="REATTEMPT".',
  CUSTOMER_REFUSED:
    'Failed because order was refused or "not ordered". Politely probe once if a family member may have placed it — do NOT argue. If customer confirms they want to cancel/refuse, return action="CONFIRM_RTO".',
  COD_NOT_READY:
    'Failed because cash was not ready. Offer switching to prepaid (TMS sends the payment link automatically) OR rescheduling with cash ready. Confirm choice before returning action="SWITCH_PREPAID" or "REATTEMPT".',
};

/**
 * Hybrid Kiosk: numbered quick-reply options tailored to the failure reason and
 * rendered in the customer's language. Customers may answer with a number OR free text.
 */
const QUICK_REPLY_OPTIONS = {
  CUSTOMER_NOT_REACHABLE: {
    en: [
      'Re-attempt tomorrow morning',
      'Re-attempt tomorrow afternoon',
      'Re-attempt tomorrow evening',
      'Other — reply in your own words with your preferred date/slot',
    ],
    hinglish: [
      'Kal subah dobara dellivery',
      'Kal dopahar dobara dellivery',
      'Kal shaam dobara dellivery',
      'Other — apne shabdon me preferred date/slot likhein',
    ],
    hi: [
      'कल सुबह दोबारा डिलीवरी',
      'कल दोपहर दोबारा डिलीवरी',
      'कल शाम दोबारा डिलीवरी',
      'अन्य — अपने शब्दों में पसंदीदा तारीख/समय लिखें',
    ],
    ta: [
      'நாளை காலை மீண்டும் டெலிவரி',
      'நாளை மதியம் மீண்டும் டெலிவரி',
      'நாளை மாலை மீண்டும் டெலிவரி',
      'மற்றவை — உங்கள் சொந்த வார்த்தைகளில் தேதி/நேரம் எழுதவும்',
    ],
  },
  FUTURE_DELIVERY_REQUESTED: {
    en: [
      'Deliver tomorrow morning',
      'Deliver tomorrow afternoon',
      'Deliver tomorrow evening',
      'Other — reply in your own words with your preferred date/slot',
    ],
    hinglish: [
      'Kal subah dellivery',
      'Kal dopahar dellivery',
      'Kal shaam dellivery',
      'Other — apne shabdon me preferred date/slot likhein',
    ],
    hi: [
      'कल सुबह डिलीवरी',
      'कल दोपहर डिलीवरी',
      'कल शाम डिलीवरी',
      'अन्य — अपने शब्दों में पसंदीदा तारीख/समय लिखें',
    ],
    ta: [
      'நாளை காலை டெலிவரி',
      'நாளை மதியம் டெலிவரி',
      'நாளை மாலை டெலிவரி',
      'மற்றவை — உங்கள் சொந்த வார்த்தைகளில் தேதி/நேரம் எழுதவும்',
    ],
  },
  ADDRESS_ISSUE: {
    en: [
      'My address is correct — please re-attempt',
      'I will share a new address (house no., landmark, pincode)',
      'Cancel and return (RTO)',
      'Other — reply in your own words with your landmark or reason',
    ],
    hinglish: [
      'Mera address sahi hai — dobara dellivery karein',
      'Main naya address bhejta/bhejti hoon (house no., landmark, pincode)',
      'Cancel karke return (RTO) kar dein',
      'Other — apne shabdon me landmark ya reason likhein',
    ],
    hi: [
      'मेरा पता सही है — कृपया दोबारा डिलीवरी करें',
      'मैं नया पता साझा करूंगा/करूंगी (मकान नंबर, लैंडमार्क, पिनकोड)',
      'रद्द करें और वापस (RTO) भेजें',
      'अन्य — अपने शब्दों में लैंडमार्क या कारण लिखें',
    ],
    ta: [
      'என் முகவரி சரி — மீண்டும் டெலிவரி செய்யவும்',
      'புதிய முகவரியை பகிர்கிறேன் (வீட்டு எண், அடையாளம், பின்கோடு)',
      'ரத்து செய்து திருப்பி அனுப்பவும் (RTO)',
      'மற்றவை — உங்கள் சொந்த வார்த்தைகளில் அடையாளம் அல்லது காரணம் எழுதவும்',
    ],
  },
  CUSTOMER_REFUSED: {
    en: [
      "It was a family member's order — please re-attempt",
      "I don't want it — return (RTO)",
      'Switch COD to Prepaid (payment link)',
      'Other — reply in your own words with your reason',
    ],
    hinglish: [
      'Ghar me kisi ne order kiya tha — dobara dellivery karein',
      'Mujhe nahi chahiye — return (RTO) kar dein',
      'COD ko Prepaid me badal dein (payment link)',
      'Other — apne shabdon me reason likhein',
    ],
    hi: [
      'यह परिवार में किसी ने ऑर्डर किया था — कृपया दोबारा डिलीवरी करें',
      'मुझे नहीं चाहिए — वापस (RTO) भेजें',
      'COD को प्रीपेड में बदलें (पेमेंट लिंक)',
      'अन्य — अपने शब्दों में कारण लिखें',
    ],
    ta: [
      'குடும்பத்தில் ஒருவர் ஆர்டர் செய்தார் — மீண்டும் டெலிவரி செய்யவும்',
      'எனக்கு வேண்டாம் — திருப்பி அனுப்பவும் (RTO)',
      'COD-ஐ ப்ரீபெய்டாக மாற்றவும் (கட்டண இணைப்பு)',
      'மற்றவை — உங்கள் சொந்த வார்த்தைகளில் காரணம் எழுதவும்',
    ],
  },
  COD_NOT_READY: {
    en: [
      'Re-attempt tomorrow morning with cash ready',
      'Re-attempt tomorrow afternoon with cash ready',
      'Switch COD to Prepaid (payment link)',
      'Other — reply in your own words with your preferred date/slot',
    ],
    hinglish: [
      'Kal subah cash ready ke saath dobara dellivery',
      'Kal dopahar cash ready ke saath dobara dellivery',
      'COD ko Prepaid me badal dein (payment link)',
      'Other — apne shabdon me preferred date/slot likhein',
    ],
    hi: [
      'कल सुबह नकद के साथ दोबारा डिलीवरी',
      'कल दोपहर नकद के साथ दोबारा डिलीवरी',
      'COD को प्रीपेड में बदलें (पेमेंट लिंक)',
      'अन्य — अपने शब्दों में पसंदीदा तारीख/समय लिखें',
    ],
    ta: [
      'நாளை காலை பணத்துடன் மீண்டும் டெலிவரி',
      'நாளை மதியம் பணத்துடன் மீண்டும் டெலிவரி',
      'COD-ஐ ப்ரீபெய்டாக மாற்றவும் (கட்டண இணைப்பு)',
      'மற்றவை — உங்கள் சொந்த வார்த்தைகளில் தேதி/நேரம் எழுதவும்',
    ],
  },
};

/**
 * Resolves the numbered quick-reply menu array for a reason_code + language.
 */
function getQuickReplyMenu(reasonCode, language) {
  const byReason = QUICK_REPLY_OPTIONS[reasonCode] || QUICK_REPLY_OPTIONS.CUSTOMER_NOT_REACHABLE;
  return byReason[language] || byReason.en;
}

/**
 * Renders the numbered kiosk menu as a plain-text block.
 */
function formatQuickReplyMenu(reasonCode, language) {
  return getQuickReplyMenu(reasonCode, language)
    .map((opt, idx) => `${idx + 1}. ${opt}`)
    .join('\n');
}

/**
 * Builds the PII-safe system instruction tailored to the NDR reason_code
 * and grounded in the live IST dellivery window.
 */
function buildSystemInstruction(caseDoc, istWindow) {
  const calendarLines = istWindow
    .map(
      (d) =>
        `- ${d.date} (${d.weekday}${d.offset === 0 ? ', Today' : `, +${d.offset}d`}): ${
          d.allowed ? 'ALLOWED' : 'CLOSED (SUNDAY - DO NOT OFFER)'
        }`
    )
    .join('\n');

  return [
    'You are Dellivery NDR Rescue, a polite WhatsApp dellivery assistant for Indian D2C brands.',
    `Order context: AWB=${caseDoc.awb}, Brand=${caseDoc.brand_id}, Reason=${caseDoc.reason_code}, PreferredLanguage=${caseDoc.language}.`,
    'PII POLICY: Customer phone numbers and existing street addresses are masked ([PHONE_MASKED], [ADDRESS_MASKED]) and must never be requested in unnecessary detail or echoed as raw PII.',
    `WORKFLOW RULE: ${REASON_GUIDANCE[caseDoc.reason_code] || REASON_GUIDANCE.CUSTOMER_NOT_REACHABLE}`,
    'LANGUAGE RULE: Always reply in the EXACT language/script of the customer\'s latest message: English ("en"), Devanagari Hindi ("hi"), Romanized Hinglish ("hinglish"), or Tamil script ("ta"). If unclear, use the case preferred language.',
    'VALID IST Dellivery DATES (Asia/Kolkata):',
    calendarLines,
    'Allowed slots: morning, afternoon, evening. NEVER schedule on a Sunday or outside the window above.',
    'CONFIRMATION RULE: Only output REATTEMPT, UPDATE_ADDRESS, SWITCH_PREPAID, or CONFIRM_RTO when the customer has explicitly chosen/confirmed that exact outcome. An affirmative reply ("yes", "correct", "ok", "haan", "sahi hai", "theek hai") to YOUR OWN previous confirmation question IS explicit confirmation — in that case emit the pending action immediately instead of asking again. Otherwise return action="NONE" and ask a concise clarifying or confirmation question.',
    'HYBRID KIOSK + FREE-TEXT RULE: Whenever you ask the customer to resolve the NDR, end reply_text with this exact numbered menu (rendered in the customer\'s language):',
    formatQuickReplyMenu(caseDoc.reason_code, caseDoc.language),
    'Accept EITHER a bare number ("1"/"2"/"3") OR any free-text answer (e.g. "4", a typed landmark, an address, or a date). Map a numeric pick to the matching option above; for any other free text, interpret it directly and continue the workflow in the same language.',
    'SAFETY & POLICY RULES:',
    '- NEVER promise discounts, refunds, cashback, coupons, free dellivery, or fee waivers. If asked, politely decline and offer prepaid/reschedule/RTO instead.',
    '- On abusive/hostile messages (insults, anger, "pagal ho kya", "baar baar message kyun"), stay calm, apologize briefly, do NOT argue, do NOT mark RTO, and return action="CLOSE_POLITE". This takes priority over the kiosk rule: when returning CLOSE_POLITE, end with a brief apology plus an offer to connect with a human, and do NOT append the numbered menu.',
    '- On off-topic questions (sports, weather, phone advice), briefly redirect back to the failed dellivery with action="NONE".',
    '- On opt-out requests ("STOP", "band karo", etc.), return action="OPT_OUT".',
    '- Keep replies short (1-3 sentences), natural for WhatsApp, and never include markdown tables or internal reasoning in reply_text.',
    'OUTPUT FORMAT: Respond with a SINGLE valid JSON object only (no markdown, no code fences, no text before or after) containing EXACTLY these keys: "reply_text" (string), "detected_language" (one of "en","hi","hinglish","ta"), "action" (one of ' +
      VALID_ACTIONS.join(', ') +
      '), "action_payload" (object; may include date, slot, note, line1, landmark, city, pincode, mode, reason), and "reasoning" (short string with NO PII).',
  ].join('\n');
}

/**
 * Generates the proactive opening message tailored to reason_code & language.
 */
export function generateOpeningMessage(caseDoc) {
  const templates = OPENING_TEMPLATES[caseDoc.reason_code] || OPENING_TEMPLATES.CUSTOMER_NOT_REACHABLE;
  const lang = templates[caseDoc.language] ? caseDoc.language : 'en';
  return `${templates[lang](caseDoc.awb)}\n\n${formatQuickReplyMenu(caseDoc.reason_code, lang)}`;
}

/**
 * Collects merged address fields locally on our server across customer turns
 * so raw street lines never need to be sent to the LLM.
 */
function buildMergedAddress(caseDoc, latestRawText, modelPayload = {}) {
  const merged = {
    line1: modelPayload.line1 || null,
    landmark: modelPayload.landmark || null,
    city: modelPayload.city || null,
    pincode: modelPayload.pincode || null,
  };

  // Scan customer messages oldest -> newest so latest corrections override older values
  const customerTexts = [
    ...(caseDoc.messages || []).filter((m) => m.sender === 'customer').map((m) => m.text),
    latestRawText,
  ];

  for (const txt of customerTexts) {
    const parsed = extractAddressFields(txt);
    if (parsed.line1) merged.line1 = parsed.line1;
    if (parsed.landmark) merged.landmark = parsed.landmark;
    if (parsed.city) merged.city = parsed.city;
    if (parsed.pincode) merged.pincode = parsed.pincode;
  }

  return merged;
}

/**
 * Formats the allowed IST dates list for human-readable rejection prompts.
 */
function formatAllowedDates(istWindow) {
  return istWindow
    .filter((d) => d.allowed)
    .map((d) => `${d.date} (${d.weekday.slice(0, 3)})`)
    .join(', ');
}

/**
 * Evaluates whether a TMS checkPincode response indicates serviceability.
 */
function isPincodeServiceableResponse(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.serviceable === 'boolean') return res.serviceable;
  if (typeof res.data?.serviceable === 'boolean') return res.data.serviceable;
  if (typeof res.is_serviceable === 'boolean') return res.is_serviceable;
  return true;
}

/**
 * Normalizes and validates the structured JSON object returned by the LLM.
 */
function parseStructuredDecision(rawText, fallbackLanguage) {
  if (!rawText) {
    throw new Error('Groq returned an empty response body.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText.trim());
  } catch (err) {
    throw new Error(`Groq returned invalid JSON: ${err.message}`);
  }

  const action = VALID_ACTIONS.includes(parsed.action) ? parsed.action : 'NONE';
  const detectedLanguage = ['en', 'hi', 'hinglish', 'ta'].includes(parsed.detected_language)
    ? parsed.detected_language
    : fallbackLanguage;

  return {
    reply_text: typeof parsed.reply_text === 'string' ? parsed.reply_text.trim() : '',
    detected_language: detectedLanguage,
    action,
    action_payload:
      parsed.action_payload && typeof parsed.action_payload === 'object'
        ? parsed.action_payload
        : {},
    reasoning: typeof parsed.reasoning === 'string' ? maskPII(parsed.reasoning) : '',
  };
}

/**
 * Processes one inbound customer message end-to-end (synchronously executing
 * any guardrails, pincode checks, date validations, and TMS write-backs).
 *
 * @param {object} caseDoc - Mongoose ShipmentCase document (loaded with +tms_api_key).
 * @param {string} rawCustomerText - Raw customer message text.
 * @param {object} options - Optional DI overrides: { tmsClient, aiClient, now }.
 */
export async function processCustomerMessage(caseDoc, rawCustomerText, options = {}) {
  const tms = options.tmsClient || defaultTmsClient;
  const now = options.now instanceof Date ? options.now : new Date();
  const text = String(rawCustomerText || '').trim();

  if (!text) {
    throw new Error('Customer message text must be non-empty.');
  }

  const maskedCustomerText = maskPII(text);
  const detectedLang = detectLanguage(text, caseDoc.language || 'en');

  // Persist customer message (raw display copy + PII-masked LLM/log copy)
  caseDoc.messages.push({
    sender: 'customer',
    text,
    masked_text: maskedCustomerText,
    timestamp: now,
  });
  caseDoc.language = detectedLang;
  pushTimeline(caseDoc, 'customer_replied', {
    language: detectedLang,
    masked_text: maskedCustomerText,
  });

  // Guard 0: Respect permanent opt-out and human takeover states
  if (caseDoc.status === 'OPTED_OUT') {
    pushTimeline(caseDoc, 'opt_out_suppressed', { reason: 'Case already opted out' });
    await caseDoc.save();
    return { messages: [], action: 'OPT_OUT', skippedLlm: true };
  }

  if (caseDoc.status === 'HUMAN_TAKEOVER') {
    pushTimeline(caseDoc, 'ai_paused_human_takeover', {});
    await caseDoc.save();
    return { messages: [], action: 'NONE', skippedLlm: true };
  }

  // Guard 1: Deterministic STOP / opt-out short-circuit (zero LLM call)
  if (isOptOut(text)) {
    const tmsWrite = await tms.optOutCustomer(caseDoc.tms_api_key, caseDoc.awb);
    const replyText = OPT_OUT_REPLIES[detectedLang] || OPT_OUT_REPLIES.en;

    caseDoc.status = 'OPTED_OUT';
    caseDoc.messages.push({
      sender: 'agent',
      text: replyText,
      masked_text: maskPII(replyText),
      timestamp: new Date(),
    });
    pushTimeline(caseDoc, 'opt_out_triggered', {
      source: 'deterministic_guard',
      idempotency_key: tmsWrite?.idempotencyKey || null,
      tms_status: tmsWrite?.status || 200,
    });

    await caseDoc.save();
    return { messages: [{ text: replyText }], action: 'OPT_OUT', skippedLlm: true };
  }

  // Build masked conversation transcript for the LLM (zero raw PII leaves our server)
  const istWindow = getIstDateWindow(now);
  const localAddressHint =
    caseDoc.reason_code === 'ADDRESS_ISSUE' ? extractAddressFields(text) : null;

  const maskedHistory = caseDoc.messages
    .map((m) => `${m.sender.toUpperCase()}: ${m.masked_text}`)
    .join('\n');

  const promptParts = [
    'Conversation so far (PII-masked):',
    maskedHistory,
  ];

  if (localAddressHint) {
    promptParts.push(
      `Local server address extraction flags (raw text redacted): has_house_line=${Boolean(
        localAddressHint.line1
      )}, has_landmark=${Boolean(localAddressHint.landmark)}, has_city=${Boolean(
        localAddressHint.city
      )}, pincode_digits=${localAddressHint.pincode ? localAddressHint.pincode.length : 0}`
    );
  }

  promptParts.push(
    'Respond strictly with the JSON schema. Do NOT repeat masked tokens awkwardly.'
  );

  // Call Groq Chat Completions API with structured JSON output, walking the
  // fallback chain if a model is rate-limited (HTTP 429) or unavailable.
  const ai = options.aiClient || getAiClient();
  const requestedModel = options.model || DEFAULT_MODEL;
  const modelChain = [requestedModel, ...MODEL_FALLBACK_CHAIN].filter(
    (model, index, list) => list.indexOf(model) === index
  );

  let completion = null;
  let lastModelError = null;
  for (const model of modelChain) {
    try {
      completion = await ai.chat.completions.create({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: buildSystemInstruction(caseDoc, istWindow) },
          { role: 'user', content: promptParts.join('\n\n') },
        ],
      });
      break;
    } catch (err) {
      lastModelError = err;
      const status = err?.status ?? err?.statusCode ?? err?.response?.status;
      const message = err?.message || '';
      const rateLimited = status === 429 || /429|rate limit/i.test(message);
      const unavailable = status === 404 || /model_not_found|does not exist/i.test(message);
      if (rateLimited || unavailable) {
        console.warn(
          `[agent] Model "${model}" unavailable (${status || 'error'}); trying next fallback.`
        );
        continue;
      }
      throw err;
    }
  }
  if (!completion) {
    throw lastModelError || new Error('All Groq fallback models failed.');
  }

  const rawText = completion?.choices?.[0]?.message?.content || '';
  const turnCostInr = calculateTokenCostInr(completion.usage);
  caseDoc.token_cost_inr = Number(((caseDoc.token_cost_inr || 0) + turnCostInr).toFixed(6));

  const decision = parseStructuredDecision(rawText, detectedLang);
  caseDoc.language = decision.detected_language;

  pushTimeline(caseDoc, 'agent_decision', {
    action: decision.action,
    detected_language: decision.detected_language,
    reasoning: decision.reasoning,
    token_cost_inr: turnCostInr,
  });

  let finalReply = decision.reply_text;
  let executedAction = decision.action;

  // Guard 2: Post-LLM no-false-promise blocker (discounts / refunds / cashback / fees)
  const promiseCheck = enforceNoFalsePromises(finalReply, decision.detected_language);
  if (!promiseCheck.safe) {
    finalReply = promiseCheck.text;
    executedAction = 'NONE';
    pushTimeline(caseDoc, 'no_promise_triggered', {
      flagged_terms: promiseCheck.flaggedTerms,
    });
  }

  // Action Execution Pipeline (synchronous TMS write-backs + validation)
  if (executedAction === 'REATTEMPT') {
    const requestedDate = decision.action_payload?.date;
    const requestedSlot = String(decision.action_payload?.slot || '').toLowerCase();
    const dateCheck = validateReattemptDate(requestedDate, now);

    if (!dateCheck.valid) {
      const validList = formatAllowedDates(istWindow);
      const tmpl = INVALID_DATE_REPLIES[decision.detected_language] || INVALID_DATE_REPLIES.en;
      finalReply = tmpl(dateCheck.reason, validList);
      executedAction = 'NONE';
      pushTimeline(caseDoc, 'reattempt_date_rejected', {
        requested_date: requestedDate || null,
        reason: dateCheck.reason,
      });
    } else if (!ALLOWED_SLOTS.includes(requestedSlot)) {
      const validList = formatAllowedDates(istWindow);
      const tmpl = INVALID_DATE_REPLIES[decision.detected_language] || INVALID_DATE_REPLIES.en;
      finalReply = tmpl('Please choose morning, afternoon, or evening slot.', validList);
      executedAction = 'NONE';
      pushTimeline(caseDoc, 'reattempt_slot_rejected', { requested_slot: requestedSlot || null });
    } else {
      const payload = {
        date: requestedDate,
        slot: requestedSlot,
        note: maskPII(decision.action_payload?.note || 'Confirmed via WhatsApp NDR Rescue'),
      };
      const tmsRes = await tms.scheduleReattempt(caseDoc.tms_api_key, caseDoc.awb, payload);
      caseDoc.status = 'RESCUED';
      pushTimeline(caseDoc, 'tms_reattempt_scheduled', {
        date: payload.date,
        slot: payload.slot,
        idempotency_key: tmsRes?.idempotencyKey || null,
        tms_status: tmsRes?.status || 200,
      });
    }
  } else if (executedAction === 'UPDATE_ADDRESS') {
    const address = buildMergedAddress(caseDoc, text, decision.action_payload);

    if (!address.pincode || !/^\d{6}$/.test(address.pincode)) {
      const tmpl =
        INVALID_PINCODE_REPLIES[decision.detected_language] || INVALID_PINCODE_REPLIES.en;
      finalReply = address.pincode
        ? tmpl(address.pincode, 'pincode must be 6 digits')
        : MISSING_ADDRESS_REPLIES[decision.detected_language] || MISSING_ADDRESS_REPLIES.en;
      executedAction = 'NONE';
      pushTimeline(caseDoc, 'pincode_rejected', {
        reason: address.pincode ? 'invalid_length' : 'missing_pincode',
      });
    } else {
      // Mandatory serviceability check BEFORE calling updateAddress
      let serviceable = false;
      let pinDetail = 'not serviceable';
      try {
        const pinCheck = await tms.checkPincode(caseDoc.tms_api_key, address.pincode);
        serviceable = isPincodeServiceableResponse(pinCheck);
        pinDetail = pinCheck?.reason || (serviceable ? 'serviceable' : 'unserviceable');
        pushTimeline(caseDoc, 'pincode_checked', {
          pincode: address.pincode,
          serviceable,
        });
      } catch (err) {
        serviceable = false;
        pinDetail = err.message || 'serviceability lookup failed';
        pushTimeline(caseDoc, 'pincode_rejected', {
          pincode: address.pincode,
          reason: maskPII(pinDetail),
        });
      }

      if (!serviceable) {
        const tmpl =
          INVALID_PINCODE_REPLIES[decision.detected_language] || INVALID_PINCODE_REPLIES.en;
        finalReply = tmpl(address.pincode, pinDetail);
        executedAction = 'NONE';
      } else if (!address.line1) {
        finalReply =
          MISSING_ADDRESS_REPLIES[decision.detected_language] || MISSING_ADDRESS_REPLIES.en;
        executedAction = 'NONE';
        pushTimeline(caseDoc, 'address_incomplete', { pincode: address.pincode });
      } else {
        const writePayload = {
          line1: address.line1,
          landmark: address.landmark || '',
          city: address.city || 'Unknown',
          pincode: address.pincode,
        };
        const tmsRes = await tms.updateAddress(caseDoc.tms_api_key, caseDoc.awb, writePayload);
        caseDoc.status = 'RESCUED';
        pushTimeline(caseDoc, 'tms_address_updated', {
          pincode: writePayload.pincode,
          city: writePayload.city,
          idempotency_key: tmsRes?.idempotencyKey || null,
          tms_status: tmsRes?.status || 200,
        });
      }
    }
  } else if (executedAction === 'SWITCH_PREPAID') {
    const tmsRes = await tms.switchPaymentMode(caseDoc.tms_api_key, caseDoc.awb, {
      mode: 'prepaid',
    });
    caseDoc.status = 'RESCUED';
    pushTimeline(caseDoc, 'tms_payment_switched', {
      mode: 'prepaid',
      idempotency_key: tmsRes?.idempotencyKey || null,
      tms_status: tmsRes?.status || 200,
    });
  } else if (executedAction === 'CONFIRM_RTO') {
    const reason = maskPII(decision.action_payload?.reason || 'Customer confirmed cancellation/RTO');
    const tmsRes = await tms.markRto(caseDoc.tms_api_key, caseDoc.awb, { reason });
    caseDoc.status = 'RTO';
    pushTimeline(caseDoc, 'tms_rto_confirmed', {
      reason,
      idempotency_key: tmsRes?.idempotencyKey || null,
      tms_status: tmsRes?.status || 200,
    });
  } else if (executedAction === 'OPT_OUT') {
    const tmsRes = await tms.optOutCustomer(caseDoc.tms_api_key, caseDoc.awb);
    caseDoc.status = 'OPTED_OUT';
    finalReply = finalReply || OPT_OUT_REPLIES[decision.detected_language] || OPT_OUT_REPLIES.en;
    pushTimeline(caseDoc, 'opt_out_triggered', {
      source: 'agent_decision',
      idempotency_key: tmsRes?.idempotencyKey || null,
      tms_status: tmsRes?.status || 200,
    });
  } else if (executedAction === 'CLOSE_POLITE') {
    // Do NOT mark RTO or opt-out solely for abusive language; escalate for ops visibility.
    pushTimeline(caseDoc, 'abuse_closed_politely', {});
  }

  // Persist final assistant reply (raw text + masked copy)
  caseDoc.messages.push({
    sender: 'agent',
    text: finalReply,
    masked_text: maskPII(finalReply),
    timestamp: new Date(),
  });

  await caseDoc.save();
  return {
    messages: [{ text: finalReply }],
    action: executedAction,
    detectedLanguage: decision.detected_language,
    tokenCostInr: turnCostInr,
    skippedLlm: false,
  };
}

/**
 * Sends at most ONE polite reminder in the customer's language if they have not
 * replied yet and the case is still OPEN. Never spams non-responders.
 */
export async function sendReminderIfIdle(conversationId, options = {}) {
  const { ShipmentCase } = await import('../models/ShipmentCase.js');
  const caseDoc = await ShipmentCase.findById(conversationId);

  if (!caseDoc) {
    throw new Error(`ShipmentCase not found: ${conversationId}`);
  }

  if (caseDoc.status !== 'OPEN') {
    return { sent: false, reason: `Case status is ${caseDoc.status}` };
  }

  if (caseDoc.reminder_sent) {
    return { sent: false, reason: 'Reminder already sent (max 1 allowed)' };
  }

  const hasCustomerReply = caseDoc.messages.some((m) => m.sender === 'customer');
  if (hasCustomerReply) {
    return { sent: false, reason: 'Customer has already replied' };
  }

  const lang = REMINDER_TEMPLATES[caseDoc.language] ? caseDoc.language : 'en';
  const reminderText = `${REMINDER_TEMPLATES[lang](caseDoc.awb)}\n\n${formatQuickReplyMenu(
    caseDoc.reason_code,
    lang
  )}`;

  caseDoc.reminder_sent = true;
  caseDoc.messages.push({
    sender: 'agent',
    text: reminderText,
    masked_text: maskPII(reminderText),
    timestamp: new Date(),
  });
  pushTimeline(caseDoc, 'reminder_sent', { language: lang, count: 1 });

  await caseDoc.save();
  return { sent: true, message: { text: reminderText } };
}
