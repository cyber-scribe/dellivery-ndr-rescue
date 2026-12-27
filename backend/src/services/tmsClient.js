import crypto from 'node:crypto';

const DEFAULT_BASE_URL = 'https://d2fx6o52qv8n2b.cloudfront.net';
const DEFAULT_RATE_LIMIT_PER_MIN = 30;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 4;
const ONE_MINUTE_MS = 60_000;

/**
 * Custom error thrown by TmsClient with HTTP metadata attached.
 */
export class TmsError extends Error {
  constructor(message, { status = null, code = 'TMS_ERROR', body = null, retryable = false } = {}) {
    super(message);
    this.name = 'TmsError';
    this.status = status;
    this.code = code;
    this.body = body;
    this.retryable = retryable;
  }
}

/**
 * Returns a short, non-reversible SHA-256 fingerprint for an API key.
 * Used as the rate-limiter bucket key and in logs so raw keys are never printed.
 */
export function fingerprintKey(apiKey) {
  return crypto.createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 12);
}

/**
 * Recursively sorts object keys so identical payloads always serialize
 * to the exact same JSON string for deterministic Idempotency-Key hashing.
 */
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const sortedKeys = Object.keys(value).sort();
  const entries = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`
  );
  return `{${entries.join(',')}}`;
}

/**
 * Generates a deterministic Idempotency-Key for TMS write endpoints.
 * Retrying a write whose response was dropped re-sends the exact same key,
 * allowing the TMS to replay the saved outcome instead of double-scheduling.
 */
export function buildIdempotencyKey(awb, action, payload = {}) {
  const input = `${String(awb).trim()}:${String(action).trim()}:${canonicalJson(payload)}`;
  const hash = crypto.createHash('sha256').update(input).digest('hex').slice(0, 32);
  return `ndr-${hash}`;
}

/**
 * Parses an HTTP Retry-After header (either integer seconds or HTTP-date).
 * Returns wait duration in milliseconds, clamped to a safe range.
 */
function parseRetryAfterMs(headerValue, fallbackMs = 2_000) {
  if (!headerValue) return fallbackMs;

  const trimmed = String(headerValue).trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Math.max(Number(trimmed) * 1_000, 250), 60_000);
  }

  const targetDateMs = Date.parse(trimmed);
  if (!Number.isNaN(targetDateMs)) {
    return Math.min(Math.max(targetDateMs - Date.now(), 250), 60_000);
  }

  return fallbackMs;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitter(maxMs = 250) {
  return Math.floor(Math.random() * maxMs);
}

/**
 * Per-API-key FIFO sliding-window rate limiter.
 * Guarantees at most `maxPerMinute` requests are dispatched in any rolling
 * 60-second window and respects global pauses set by HTTP 429 Retry-After.
 */
class PerKeyRateLimiter {
  constructor(maxPerMinute = DEFAULT_RATE_LIMIT_PER_MIN) {
    this.maxPerMinute = maxPerMinute;
    this.buckets = new Map();
  }

  _getBucket(keyHash) {
    if (!this.buckets.has(keyHash)) {
      this.buckets.set(keyHash, {
        timestamps: [],
        pausedUntil: 0,
        queue: Promise.resolve(),
      });
    }
    return this.buckets.get(keyHash);
  }

  /**
   * Pauses further requests for the given key until `Date.now() + waitMs`.
   */
  pause(keyHash, waitMs) {
    const bucket = this._getBucket(keyHash);
    const target = Date.now() + waitMs;
    if (target > bucket.pausedUntil) {
      bucket.pausedUntil = target;
    }
  }

  /**
   * Serializes slot acquisition per API key so concurrent callers never burst
   * past the 30 req/min limit.
   */
  acquire(keyHash) {
    const bucket = this._getBucket(keyHash);

    const next = bucket.queue.then(async () => {
      while (true) {
        const now = Date.now();

        // Honor any active Retry-After pause triggered by a 429 response
        if (bucket.pausedUntil > now) {
          await sleep(bucket.pausedUntil - now);
          continue;
        }

        // Drop request timestamps older than the rolling 60s window
        const cutoff = now - ONE_MINUTE_MS;
        while (bucket.timestamps.length > 0 && bucket.timestamps[0] <= cutoff) {
          bucket.timestamps.shift();
        }

        if (bucket.timestamps.length < this.maxPerMinute) {
          bucket.timestamps.push(now);
          return;
        }

        const waitMs = bucket.timestamps[0] + ONE_MINUTE_MS - now + 25;
        await sleep(Math.max(waitMs, 50));
      }
    });

    // Keep the chain alive even if a prior caller throws
    bucket.queue = next.catch(() => {});
    return next;
  }
}

/**
 * Validates that the configured TMS base URL uses http(s).
 */
function normalizeBaseUrl(rawUrl) {
  const parsed = new URL(rawUrl || DEFAULT_BASE_URL);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid TMS_BASE_URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Safely parses JSON or plain-text response bodies without crashing on empty
 * or HTML gateway error responses.
 */
async function readResponseBody(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

/**
 * Resilient client for the Dellivery mock TMS API.
 * - Accepts `tms_api_key` dynamically per call (never hardcoded).
 * - Enforces <= 30 req/min per API key with sliding window + Retry-After pause.
 * - Retries 5xx errors and network timeouts with exponential backoff + jitter.
 * - Auto-paginates GET /v1/ndr until next_page === null.
 * - Sends deterministic Idempotency-Key headers on all POST write endpoints.
 */
export class TmsClient {
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl || process.env.TMS_BASE_URL || DEFAULT_BASE_URL);
    this.timeoutMs = Number(options.timeoutMs || process.env.TMS_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
    this.maxRetries = Number(options.maxRetries || process.env.TMS_MAX_RETRIES || DEFAULT_MAX_RETRIES);
    this.rateLimitPerMin = Number(
      options.rateLimitPerMin || process.env.TMS_RATE_LIMIT_PER_MIN || DEFAULT_RATE_LIMIT_PER_MIN
    );
    this.maxRateLimitRetries = Number(options.maxRateLimitRetries || 5);
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.rateLimiter = new PerKeyRateLimiter(this.rateLimitPerMin);
    this.logger = options.logger || null;

    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Global fetch is unavailable; use Node.js 20+ or pass options.fetchImpl.');
    }
  }

  _log(level, message, meta = {}) {
    if (this.logger && typeof this.logger[level] === 'function') {
      this.logger[level](message, meta);
    }
  }

  /**
   * Core HTTP request runner with per-key rate limiting, Retry-After handling
   * for HTTP 429, timeout aborting, and exponential backoff for 5xx/network errors.
   */
  async _request({
    method,
    path,
    apiKey = null,
    requiresAuth = true,
    body = undefined,
    idempotencyKey = null,
    query = null,
  }) {
    if (requiresAuth && (!apiKey || typeof apiKey !== 'string' || !apiKey.trim())) {
      throw new TmsError('A non-empty tms_api_key is required for this TMS call.', {
        code: 'MISSING_API_KEY',
      });
    }

    const url = new URL(`${this.baseUrl}${path}`);
    if (query && typeof query === 'object') {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const keyHash = requiresAuth ? fingerprintKey(apiKey) : 'public-sandbox';
    const headers = { Accept: 'application/json' };

    if (requiresAuth) {
      headers.Authorization = `Bearer ${apiKey.trim()}`;
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }

    let retryAttempt = 0;
    let rateLimitHits = 0;

    while (true) {
      await this.rateLimiter.acquire(keyHash);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
      const totalAttempt = retryAttempt + rateLimitHits + 1;

      try {
        const response = await this.fetchImpl(url.toString(), {
          method,
          headers,
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);
        const data = await readResponseBody(response);

        // Handle rate limiting (429) without burning a 5xx retry slot
        if (response.status === 429) {
          rateLimitHits += 1;
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after')) + jitter(300);
          this.rateLimiter.pause(keyHash, retryAfterMs);

          this._log('warn', 'TMS 429 rate limited; pausing key bucket', {
            keyHash,
            path,
            retryAfterMs,
            rateLimitHits,
          });

          if (rateLimitHits > this.maxRateLimitRetries) {
            throw new TmsError(`TMS rate limit persisted after ${rateLimitHits} retries.`, {
              status: 429,
              code: 'RATE_LIMIT_EXHAUSTED',
              body: data,
              retryable: true,
            });
          }
          continue;
        }

        // Retry transient 5xx server failures with exponential backoff + jitter
        if (response.status >= 500 && response.status < 600) {
          if (retryAttempt < this.maxRetries) {
            const backoffMs = Math.min(8_000, 500 * 2 ** retryAttempt) + jitter(350);
            retryAttempt += 1;

            this._log('warn', 'TMS 5xx error; retrying with backoff', {
              keyHash,
              method,
              path,
              status: response.status,
              retryAttempt,
              backoffMs,
              idempotencyKey,
            });

            await sleep(backoffMs);
            continue;
          }

          throw new TmsError(`TMS ${method} ${path} failed with HTTP ${response.status} after ${retryAttempt + 1} attempts.`, {
            status: response.status,
            code: 'TMS_SERVER_ERROR',
            body: data,
            retryable: true,
          });
        }

        // Non-retryable 4xx client errors
        if (!response.ok) {
          const message =
            (data && (data.error || data.message)) ||
            `TMS ${method} ${path} failed with HTTP ${response.status}.`;
          throw new TmsError(message, {
            status: response.status,
            code: 'TMS_CLIENT_ERROR',
            body: data,
            retryable: false,
          });
        }

        return {
          data,
          status: response.status,
          attempts: totalAttempt,
          idempotencyKey,
        };
      } catch (err) {
        clearTimeout(timeoutId);

        // Propagate structured TmsError directly
        if (err instanceof TmsError) {
          throw err;
        }

        // Retry timeouts, aborted connections, and transient network failures
        const isTimeout = err?.name === 'AbortError';
        if (retryAttempt < this.maxRetries) {
          const backoffMs = Math.min(8_000, 500 * 2 ** retryAttempt) + jitter(350);
          retryAttempt += 1;

          this._log('warn', isTimeout ? 'TMS timeout; retrying' : 'TMS network error; retrying', {
            keyHash,
            method,
            path,
            retryAttempt,
            backoffMs,
            idempotencyKey,
            error: err?.message,
          });

          await sleep(backoffMs);
          continue;
        }

        throw new TmsError(
          `TMS ${method} ${path} ${isTimeout ? 'timed out' : 'network failure'} after ${retryAttempt + 1} attempts: ${err?.message}`,
          {
            status: null,
            code: isTimeout ? 'TMS_TIMEOUT' : 'TMS_NETWORK_ERROR',
            retryable: true,
          }
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Sandbox helpers (used by testTmsSandbox.js and local testing)
  // ---------------------------------------------------------------------------

  async createSandboxTenant(name = 'dellivery-ndr-rescue-test') {
    const res = await this._request({
      method: 'POST',
      path: '/v1/sandbox/tenants',
      requiresAuth: false,
      body: { name },
    });
    return res.data;
  }

  async createSandboxNdr(tmsApiKey, { reason_code, language = 'en', customer_name = 'Test Customer' } = {}) {
    const res = await this._request({
      method: 'POST',
      path: '/v1/sandbox/ndr',
      apiKey: tmsApiKey,
      body: { reason_code, language, customer_name },
    });
    return res.data;
  }

  // ---------------------------------------------------------------------------
  // Read endpoints
  // ---------------------------------------------------------------------------

  async listNdrs(tmsApiKey, { status = 'open', page = 1, perPage = 50, awb = undefined } = {}) {
    const res = await this._request({
      method: 'GET',
      path: '/v1/ndr',
      apiKey: tmsApiKey,
      query: {
        status: awb ? undefined : status,
        page,
        per_page: perPage,
        awb,
      },
    });
    return res.data;
  }

  async getNdrByAwb(tmsApiKey, awb) {
    return this.listNdrs(tmsApiKey, { awb, page: 1, perPage: 50 });
  }

  /**
   * Auto-pagination helper for GET /v1/ndr.
   * Follows `next_page` until it is null (or maxPages is reached) and
   * deduplicates events by `ndr_id` / `awb`.
   */
  async fetchAllNdrs(tmsApiKey, { status = 'open', perPage = 50, maxPages = 200 } = {}) {
    const events = [];
    const seen = new Set();
    let page = 1;
    let pagesFetched = 0;

    while (page !== null && page !== undefined && pagesFetched < maxPages) {
      const payload = await this.listNdrs(tmsApiKey, { status, page, perPage });
      pagesFetched += 1;

      const batch = Array.isArray(payload)
        ? payload
        : payload?.items || payload?.data || payload?.ndrs || payload?.results || [];

      for (const event of batch) {
        const dedupeKey = event?.ndr_id || `${event?.awb}:${event?.attempted_at || ''}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          events.push(event);
        }
      }

      // Stop cleanly when next_page is explicitly null/undefined or batch is empty
      if (batch.length === 0 || payload?.next_page === null || payload?.next_page === undefined) {
        break;
      }

      const nextPage = Number(payload.next_page);
      if (!Number.isFinite(nextPage) || nextPage <= page) {
        break;
      }
      page = nextPage;
    }

    return { items: events, pagesFetched, total: events.length };
  }

  async getShipment(tmsApiKey, awb) {
    const res = await this._request({
      method: 'GET',
      path: `/v1/shipments/${encodeURIComponent(String(awb).trim())}`,
      apiKey: tmsApiKey,
    });
    return res.data;
  }

  async checkPincode(tmsApiKey, pincode) {
    const cleanPin = String(pincode).trim();
    const res = await this._request({
      method: 'GET',
      path: `/v1/pincodes/${encodeURIComponent(cleanPin)}`,
      apiKey: tmsApiKey,
    });
    return res.data;
  }

  // ---------------------------------------------------------------------------
  // Idempotent write endpoints (deterministic Idempotency-Key header)
  // ---------------------------------------------------------------------------

  async _postShipmentAction(tmsApiKey, awb, action, endpointSuffix, payload = {}, idempotencyKeyOverride = null) {
    const cleanAwb = String(awb).trim();
    const idempotencyKey = idempotencyKeyOverride || buildIdempotencyKey(cleanAwb, action, payload);

    return this._request({
      method: 'POST',
      path: `/v1/shipments/${encodeURIComponent(cleanAwb)}/${endpointSuffix}`,
      apiKey: tmsApiKey,
      body: payload,
      idempotencyKey,
    });
  }

  async scheduleReattempt(tmsApiKey, awb, { date, slot, note = '' }, options = {}) {
    const payload = { date, slot, note };
    return this._postShipmentAction(
      tmsApiKey,
      awb,
      'reattempt',
      'reattempt',
      payload,
      options.idempotencyKey
    );
  }

  async updateAddress(tmsApiKey, awb, { line1, landmark = '', city, pincode }, options = {}) {
    const payload = { line1, landmark, city, pincode };
    return this._postShipmentAction(
      tmsApiKey,
      awb,
      'address',
      'address',
      payload,
      options.idempotencyKey
    );
  }

  async switchPaymentMode(tmsApiKey, awb, { mode = 'prepaid' } = {}, options = {}) {
    const payload = { mode };
    return this._postShipmentAction(
      tmsApiKey,
      awb,
      'payment-mode',
      'payment-mode',
      payload,
      options.idempotencyKey
    );
  }

  async markRto(tmsApiKey, awb, { reason }, options = {}) {
    const payload = { reason };
    return this._postShipmentAction(
      tmsApiKey,
      awb,
      'rto',
      'rto',
      payload,
      options.idempotencyKey
    );
  }

  async optOutCustomer(tmsApiKey, awb, options = {}) {
    return this._postShipmentAction(
      tmsApiKey,
      awb,
      'opt-out',
      'opt-out',
      {},
      options.idempotencyKey
    );
  }

  async registerWebhook(tmsApiKey, url, options = {}) {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new TmsError('Webhook URL must use http:// or https://.', {
        code: 'INVALID_WEBHOOK_URL',
      });
    }

    const idempotencyKey =
      options.idempotencyKey || buildIdempotencyKey('tenant', 'webhooks', { url: parsedUrl.toString() });

    return this._request({
      method: 'POST',
      path: '/v1/webhooks',
      apiKey: tmsApiKey,
      body: { url: parsedUrl.toString() },
      idempotencyKey,
    });
  }
}

// Shared singleton instance using environment defaults
export const tmsClient = new TmsClient();
