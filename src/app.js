'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { HttpError, toOpenAIError } = require('./errors');
const {
  extractOutput,
  reviewableText,
  buildChoice,
  buildStreamEvents,
  lastUserText,
} = require('./output');

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const STATUS_RANK = { empty: 0, allowed: 0, unchecked: 1, error: 2, blocked: 3 };

const sha256 = (value) => crypto.createHash('sha256').update(value).digest();

/** Constant-time bearer token check. Hashing first makes the lengths equal. */
function authenticate(expectedKey) {
  if (!expectedKey) return (req, res, next) => next();
  const expectedDigest = sha256(expectedKey);

  return (req, res, next) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (token && crypto.timingSafeEqual(sha256(token), expectedDigest)) return next();

    res.set('www-authenticate', 'Bearer');
    res
      .status(401)
      .json(toOpenAIError(new HttpError(401, 'Invalid or missing API key.', 'authentication_error', 'invalid_api_key')));
  };
}

function sendStream(res, events) {
  res.status(200);
  res.set({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  for (const event of events) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

function createApp({ cfg, registry, guard, log }) {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const incoming = req.get('x-request-id');
    const id = incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : crypto.randomUUID();
    res.set('x-request-id', id);
    req.log = log.child({ reqId: id });
    next();
  });

  /**
   * Runs the classifier on one piece of text. Applies the fail mode when the
   * classifier cannot give a verdict.
   */
  async function guardText(text, signal, reqLog) {
    if (!text || text.trim() === '') return { allowed: true, status: 'empty' };

    try {
      const result = await guard.classify(text, signal);
      if (result.verdict === 'BLOCK') {
        reqLog.warn({ category: result.category, chunks: result.chunks }, 'safeguard blocked content');
        return { allowed: false, status: 'blocked' };
      }
      return { allowed: true, status: 'allowed' };
    } catch (err) {
      reqLog.error({ err: err.message }, 'safeguard check failed');
      return cfg.safeguard.failMode === 'open'
        ? { allowed: true, status: 'unchecked' }
        : { allowed: false, status: 'error' };
    }
  }

  function completionRoute(kind) {
    return async (req, res, next) => {
      try {
        const body = req.body;
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HttpError(400, 'Request body must be a JSON object.');
        }
        if (typeof body.model !== 'string' || body.model === '') {
          throw new HttpError(400, 'Parameter "model" is required.', 'invalid_request_error', 'missing_parameter');
        }
        if (kind === 'chat' && !Array.isArray(body.messages)) {
          throw new HttpError(400, 'Parameter "messages" must be an array.', 'invalid_request_error', 'invalid_parameter');
        }
        if (kind === 'text' && body.prompt === undefined) {
          throw new HttpError(400, 'Parameter "prompt" is required.', 'invalid_request_error', 'missing_parameter');
        }

        const route = await registry.resolve(body.model);
        if (!route) {
          throw new HttpError(
            404,
            `The model "${body.model}" does not exist or is not served by this proxy. Models served here end in "${cfg.suffix}"; see GET /v1/models.`,
            'invalid_request_error',
            'model_not_found',
          );
        }

        const reqLog = req.log.child({ model: body.model, upstream: route.upstream.name, kind });

        // Abort upstream work if the client disconnects before we respond.
        const ac = new AbortController();
        res.on('close', () => {
          if (!res.writableFinished) ac.abort();
        });

        if (kind === 'chat' && cfg.safeguard.checkInput) {
          const input = await guardText(lastUserText(body.messages), ac.signal, reqLog);
          if (!input.allowed) {
            throw new HttpError(400, 'The request was rejected by the content policy.', 'invalid_request_error', 'content_policy_violation');
          }
        }

        // Always generate non-streaming: the full output must exist before review.
        const upstreamBody = { ...body, model: route.upstreamModel, stream: false };
        delete upstreamBody.stream_options;

        const upstreamRes =
          kind === 'chat'
            ? await route.upstream.chatCompletions(upstreamBody, ac.signal)
            : await route.upstream.completions(upstreamBody, ac.signal);

        const sourceChoices = Array.isArray(upstreamRes.choices) ? upstreamRes.choices : [];
        const choices = [];
        let worst = 'allowed';

        for (let i = 0; i < sourceChoices.length; i++) {
          const src = sourceChoices[i];
          const index = typeof src.index === 'number' ? src.index : i;
          const out = extractOutput(src, kind);
          const verdict = await guardText(reviewableText(out), ac.signal, reqLog);

          if (STATUS_RANK[verdict.status] > STATUS_RANK[worst]) worst = verdict.status;

          if (verdict.allowed) {
            choices.push(buildChoice(kind, index, src.finish_reason ?? 'stop', out));
          } else {
            choices.push(
              buildChoice(kind, index, 'content_filter', {
                text: cfg.safeguard.blockMessage,
                toolCalls: [],
              }),
            );
          }
        }

        const id = `${kind === 'chat' ? 'chatcmpl' : 'cmpl'}-${crypto.randomUUID().replace(/-/g, '')}`;
        const created = Math.floor(Date.now() / 1000);

        res.set('x-safeguard-status', worst);
        reqLog.info({ status: worst, choices: choices.length }, 'completion served');

        if (body.stream === true) {
          return sendStream(
            res,
            buildStreamEvents({
              kind,
              id,
              created,
              model: body.model,
              choices,
              usage: upstreamRes.usage,
              includeUsage: body.stream_options?.include_usage === true,
            }),
          );
        }

        return res.json({
          id,
          object: kind === 'chat' ? 'chat.completion' : 'text_completion',
          created,
          model: body.model,
          choices,
          usage: upstreamRes.usage,
        });
      } catch (err) {
        next(err);
      }
    };
  }

  app.get('/healthz', (req, res) => res.json({ status: 'ok' }));

  app.get('/readyz', (req, res) => {
    if (!registry.ready) return res.status(503).json({ status: 'not_ready' });
    return res.json({ status: 'ready', models: registry.routes.size });
  });

  app.use('/v1', authenticate(cfg.proxyApiKey));
  app.use('/v1', express.json({ limit: cfg.maxBodyBytes }));

  app.get('/v1/models', (req, res) => {
    res.json({ object: 'list', data: registry.list() });
  });
  app.post('/v1/chat/completions', completionRoute('chat'));
  app.post('/v1/completions', completionRoute('text'));

  app.use((req, res) => {
    res
      .status(404)
      .json(toOpenAIError(new HttpError(404, `Unknown route ${req.method} ${req.path}`, 'invalid_request_error', 'not_found')));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }

    let httpErr;
    if (err instanceof HttpError) {
      httpErr = err;
    } else if (err.type === 'entity.parse.failed') {
      httpErr = new HttpError(400, 'Request body is not valid JSON.', 'invalid_request_error', 'invalid_json');
    } else if (err.type === 'entity.too.large') {
      httpErr = new HttpError(413, 'Request body is too large.', 'invalid_request_error', 'request_too_large');
    } else {
      (req.log ?? log).error({ err }, 'unhandled error');
      httpErr = new HttpError(500, 'Internal server error.', 'server_error', 'internal_error');
    }

    res.status(httpErr.status).json(toOpenAIError(httpErr));
  });

  return app;
}

module.exports = { createApp };
