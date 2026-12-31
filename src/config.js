'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_POLICY_FILE = path.join(__dirname, '..', 'policies', 'default.md');

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function read(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  return value.trim();
}

function readInt(name, fallback, min) {
  const raw = read(name, undefined);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min) {
    throw new ConfigError(`${name} must be an integer >= ${min}`);
  }
  return n;
}

function readBool(name, fallback) {
  const raw = read(name, undefined);
  if (raw === undefined) return fallback;
  const v = raw.toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function readEnum(name, fallback, allowed) {
  const raw = read(name, fallback);
  if (!allowed.includes(raw)) {
    throw new ConfigError(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return raw;
}

function parseUpstreams(raw) {
  if (!raw) {
    throw new ConfigError(
      'UPSTREAMS is required, e.g. [{"name":"ollama","baseUrl":"http://localhost:11434/v1"}]',
    );
  }

  let list;
  try {
    list = JSON.parse(raw);
  } catch {
    throw new ConfigError('UPSTREAMS must be valid JSON');
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new ConfigError('UPSTREAMS must be a non-empty JSON array');
  }

  const seen = new Set();
  return list.map((entry, i) => {
    if (!entry || typeof entry.baseUrl !== 'string') {
      throw new ConfigError(`UPSTREAMS[${i}].baseUrl is required`);
    }
    let url;
    try {
      url = new URL(entry.baseUrl);
    } catch {
      throw new ConfigError(`UPSTREAMS[${i}].baseUrl is not a valid URL`);
    }
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new ConfigError(`UPSTREAMS[${i}].baseUrl must be http or https`);
    }

    const name = entry.name ?? `upstream-${i}`;
    if (seen.has(name)) throw new ConfigError(`duplicate upstream name "${name}"`);
    seen.add(name);

    let apiKey = entry.apiKey ?? '';
    if (entry.apiKeyEnv) {
      apiKey = (process.env[entry.apiKeyEnv] ?? '').trim();
      if (!apiKey) {
        throw new ConfigError(
          `UPSTREAMS[${i}] ("${name}") sets apiKeyEnv="${entry.apiKeyEnv}", but that environment variable is empty or not set`,
        );
      }
    }

    return { name, baseUrl: entry.baseUrl.replace(/\/+$/, ''), apiKey };
  });
}

function loadConfig() {
  const suffix = read('MODEL_SUFFIX', '-safer');
  if (!/^[-_.][A-Za-z0-9._-]+$/.test(suffix)) {
    throw new ConfigError('MODEL_SUFFIX must start with -, _ or . and contain only letters, digits, . _ -');
  }

  const policyFile = read('SAFEGUARD_POLICY_FILE', DEFAULT_POLICY_FILE);
  let policy;
  try {
    policy = fs.readFileSync(policyFile, 'utf8').trim();
  } catch {
    throw new ConfigError(`cannot read SAFEGUARD_POLICY_FILE: ${policyFile}`);
  }
  if (!policy) throw new ConfigError('SAFEGUARD_POLICY_FILE is empty');

  const safeguardBaseUrl = read('SAFEGUARD_BASE_URL', undefined);
  const safeguardModel = read('SAFEGUARD_MODEL', undefined);
  if (!safeguardBaseUrl || !safeguardModel) {
    throw new ConfigError('SAFEGUARD_BASE_URL and SAFEGUARD_MODEL are required');
  }

  const effort = read('SAFEGUARD_REASONING_EFFORT', '');
  if (effort && !['low', 'medium', 'high'].includes(effort)) {
    throw new ConfigError('SAFEGUARD_REASONING_EFFORT must be low, medium or high');
  }

  return {
    host: read('HOST', '127.0.0.1'),
    port: readInt('PORT', 8080, 1),
    proxyApiKey: read('PROXY_API_KEY', ''),
    suffix,
    logLevel: read('LOG_LEVEL', 'info'),
    maxBodyBytes: readInt('MAX_BODY_BYTES', 4_000_000, 1024),
    modelRefreshMs: readInt('MODEL_REFRESH_MS', 60_000, 1000),
    upstreamTimeoutMs: readInt('UPSTREAM_TIMEOUT_MS', 120_000, 1000),
    upstreams: parseUpstreams(read('UPSTREAMS', '')),
    safeguard: {
      baseUrl: safeguardBaseUrl.replace(/\/+$/, ''),
      apiKey: read('SAFEGUARD_API_KEY', ''),
      model: safeguardModel,
      policy,
      timeoutMs: readInt('SAFEGUARD_TIMEOUT_MS', 60_000, 1000),
      maxTokens: readInt('SAFEGUARD_MAX_TOKENS', 2048, 64),
      maxChunkChars: readInt('SAFEGUARD_MAX_CHUNK_CHARS', 12_000, 500),
      reasoningEffort: effort || null,
      failMode: readEnum('SAFEGUARD_FAIL_MODE', 'closed', ['closed', 'open']),
      checkInput: readBool('SAFEGUARD_CHECK_INPUT', false),
      blockMessage: read(
        'SAFEGUARD_BLOCK_MESSAGE',
        'This response was withheld by the output safety policy.',
      ),
    },
  };
}

module.exports = { loadConfig, ConfigError };
