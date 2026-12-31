'use strict';

const pino = require('pino');
const { loadConfig, ConfigError } = require('./config');
const { UpstreamClient } = require('./upstream');
const { ModelRegistry } = require('./registry');
const { Safeguard } = require('./safeguard');
const { createApp } = require('./app');

function main() {
  const cfg = loadConfig();
  const log = pino({ level: cfg.logLevel, base: { service: 'safeguard-proxy' } });

  if (!cfg.proxyApiKey) {
    log.warn('PROXY_API_KEY is not set: the proxy accepts unauthenticated requests');
  }

  const upstreams = cfg.upstreams.map((u) => new UpstreamClient(u, { timeoutMs: cfg.upstreamTimeoutMs }));
  const registry = new ModelRegistry({ upstreams, suffix: cfg.suffix, refreshMs: cfg.modelRefreshMs, log });
  const guard = new Safeguard(cfg.safeguard, log);
  const app = createApp({ cfg, registry, guard, log });

  registry.start();

  const server = app.listen(cfg.port, cfg.host, () => {
    log.info(
      {
        host: cfg.host,
        port: cfg.port,
        upstreams: upstreams.map((u) => u.name),
        safeguardModel: cfg.safeguard.model,
        failMode: cfg.safeguard.failMode,
        checkInput: cfg.safeguard.checkInput,
      },
      'safeguard proxy listening',
    );
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    registry.stop();
    server.close(() => {
      log.info('shutdown complete');
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => {
      log.warn('forcing exit after shutdown timeout');
      process.exit(1);
    }, 15_000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

try {
  main();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`configuration error: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
