const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000').replace(
  /\/+$/,
  ''
);

async function request(path, { method = 'GET', body = undefined } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(`${API_BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const message = data?.error || `Request failed with HTTP ${response.status}`;
    const err = new Error(message);
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}

export function fetchMetrics() {
  return request('/api/ops/metrics');
}

export function fetchCases({ status = '', language = '', search = '' } = {}) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (language) params.set('language', language);
  if (search) params.set('search', search);
  const query = params.toString();
  return request(`/api/ops/cases${query ? `?${query}` : ''}`);
}

export function fetchCaseById(id) {
  return request(`/api/ops/cases/${encodeURIComponent(id)}`);
}

export function toggleHumanTakeover(id, enabled) {
  return request(`/api/ops/cases/${encodeURIComponent(id)}/takeover`, {
    method: 'POST',
    body: { enabled: Boolean(enabled) },
  });
}

export function sendHumanReply(id, text) {
  return request(`/api/ops/cases/${encodeURIComponent(id)}/human-reply`, {
    method: 'POST',
    body: { text },
  });
}

export function sendCustomerMessage(id, text) {
  return request(`/api/eval/conversations/${encodeURIComponent(id)}/messages`, {
    method: 'POST',
    body: { text },
  });
}

export function triggerReminder(id) {
  return request(`/api/ops/cases/${encodeURIComponent(id)}/reminder`, {
    method: 'POST',
  });
}

export function closeCase(id, reason = '', outcome = '') {
  return request(`/api/ops/cases/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    body: { reason, outcome },
  });
}

export function simulateNdr({ reason_code, language, customer_name }) {
  return request('/api/ops/simulate-ndr', {
    method: 'POST',
    body: { reason_code, language, customer_name },
  });
}

export { API_BASE_URL };
