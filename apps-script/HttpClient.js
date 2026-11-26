/**
 * HttpClient.gs — Fault-tolerant HTTP wrapper with backoff, full jitter, pacing, and free DNS MX checks.
 */

const HttpClient = {
  /**
   * Sleep for baseMs plus random jitter (0..jitterMs) to keep API traffic calm and predictable.
   */
  sleepJitter(baseMs, jitterMs) {
    const jitter = Math.floor(Math.random() * (jitterMs || 500));
    Utilities.sleep(Math.max(100, (baseMs || 500) + jitter));
  },

  /**
   * Fetch URL with automatic exponential backoff + jitter on 429/5xx or transient network errors.
   * Never throws on non-2xx; returns { ok, status, text, json, headers, error }.
   */
  fetchWithBackoff(url, options, maxRetries) {
    const retries = typeof maxRetries === 'number' ? maxRetries : 3;
    const reqOpts = Object.assign(
      {
        method: 'get',
        muteHttpExceptions: true,
        followRedirects: true,
      },
      options || {}
    );

    let lastError = '';
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const resp = UrlFetchApp.fetch(url, reqOpts);
        const status = resp.getResponseCode();
        const text = resp.getContentText() || '';
        const headers = resp.getAllHeaders() || {};

        if (status >= 200 && status < 300) {
          let parsed = null;
          try {
            parsed = JSON.parse(text);
          } catch (_) {
            // Non-JSON responses (e.g., Jina Reader Markdown) are valid.
          }
          return { ok: true, status, text, json: parsed, headers, error: '' };
        }

        // Retry only on rate limit or transient server failures.
        const retryable = status === 429 || (status >= 500 && status <= 504);
        if (!retryable || attempt === retries) {
          return {
            ok: false,
            status,
            text: text.slice(0, 500),
            json: null,
            headers,
            error: `HTTP ${status}: ${text.slice(0, 200)}`,
          };
        }

        const waitMs = this._computeWaitMs(attempt, headers);
        Utilities.sleep(waitMs);
      } catch (err) {
        lastError = String(err && err.message ? err.message : err);
        if (attempt === retries) {
          return { ok: false, status: 0, text: '', json: null, headers: {}, error: lastError };
        }
        Utilities.sleep(this._computeWaitMs(attempt, {}));
      }
    }

    return { ok: false, status: 0, text: '', json: null, headers: {}, error: lastError || 'Unknown HTTP failure' };
  },

  _computeWaitMs(attempt, headers) {
    const retryAfter = headers['Retry-After'] || headers['retry-after'];
    if (retryAfter && !isNaN(Number(retryAfter))) {
      // Cap Retry-After at 25s so one API hiccup never blows Apps Script's 6-minute budget.
      return Math.min(25000, Math.max(1000, Number(retryAfter) * 1000));
    }
    const baseMs = Math.min(20000, Math.pow(2, attempt) * 1500);
    const jitterMs = Math.floor(Math.random() * 1200);
    return baseMs + jitterMs;
  },

  /**
   * Free, zero-key MX record lookup via Google DNS-over-HTTPS.
   * Confirms whether a startup domain actually receives email before generating email guesses.
   */
  checkDomainMx(domain) {
    const clean = Config.extractDomain(domain);
    if (!clean) return { hasMx: false, provider: 'none', records: [] };

    const url = `https://dns.google/resolve?name=${encodeURIComponent(clean)}&type=MX`;
    const res = this.fetchWithBackoff(url, { method: 'get' }, 2);
    if (!res.ok || !res.json || !Array.isArray(res.json.Answer) || res.json.Answer.length === 0) {
      return { hasMx: false, provider: 'none', records: [] };
    }

    const records = res.json.Answer.map((a) => String(a.data || '').toLowerCase());
    const joined = records.join(' ');
    let provider = 'custom';
    if (joined.indexOf('google') !== -1 || joined.indexOf('gmail') !== -1) provider = 'google';
    else if (joined.indexOf('outlook') !== -1 || joined.indexOf('protection.outlook') !== -1) provider = 'microsoft';
    else if (joined.indexOf('zoho') !== -1) provider = 'zoho';
    else if (joined.indexOf('protonmail') !== -1) provider = 'proton';

    return { hasMx: true, provider, records };
  },
};