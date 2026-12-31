'use strict';

const { HttpError } = require('./errors');

const MAX_UPSTREAM_MESSAGE = 300;

class UpstreamClient {
  constructor({ name, baseUrl, apiKey }, { timeoutMs }) {
    this.name = name;
    this.baseUrl = baseUrl;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
  }

  /** GET {baseUrl}/models → array of model id strings. */
  async listModels() {
    const json = await this._request('GET', '/models');
    if (!json || !Array.isArray(json.data)) {
      throw new HttpError(502, `upstream "${this.name}" returned an invalid model list`, 'upstream_error', 'upstream_bad_response');
    }
    return json.data.map((m) => m?.id).filter((id) => typeof id === 'string' && id.length > 0);
  }

  chatCompletions(body, signal) {
    return this._request('POST', '/chat/completions', body, signal);
  }

  completions(body, signal) {
    return this._request('POST', '/completions', body, signal);
  }

  async _request(method, path, body, signal) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const headers = { accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let res;
    let text;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: merged,
      });
      text = await res.text();
    } catch (err) {
      // The client disconnected: let the caller's abort path handle it.
      if (signal?.aborted) throw err;
      const timedOut = err.name === 'TimeoutError';
      throw new HttpError(
        timedOut ? 504 : 502,
        `upstream "${this.name}" ${timedOut ? 'timed out' : 'is unreachable'}`,
        'upstream_error',
        timedOut ? 'upstream_timeout' : 'upstream_unreachable',
      );
    }

    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new HttpError(502, `upstream "${this.name}" returned a non-JSON response`, 'upstream_error', 'upstream_bad_response');
    }

    if (!res.ok) {
      const detail = String(json?.error?.message ?? `HTTP ${res.status}`).slice(0, MAX_UPSTREAM_MESSAGE);
      const status = res.status >= 500 ? 502 : res.status;
      throw new HttpError(status, `upstream "${this.name}" error: ${detail}`, 'upstream_error', 'upstream_error');
    }

    return json;
  }
}

module.exports = { UpstreamClient };
