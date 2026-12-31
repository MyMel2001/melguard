'use strict';

/** Minimum gap between on-demand refreshes triggered by unknown model ids. */
const RESOLVE_REFRESH_COOLDOWN_MS = 5_000;

/**
 * Keeps a map from proxy model id (upstream id + suffix) to the upstream and
 * the upstream's own model id. Refreshes periodically, and on demand when a
 * client asks for a model the registry does not know yet.
 */
class ModelRegistry {
  constructor({ upstreams, suffix, refreshMs, log }) {
    this.upstreams = upstreams;
    this.suffix = suffix;
    this.refreshMs = refreshMs;
    this.log = log.child({ component: 'registry' });
    this.routes = new Map();
    this.ready = false;
    this.lastRefreshAt = 0;
    this._inflight = null;
    this._timer = null;
  }

  start() {
    this.refresh().catch((err) => this.log.error({ err: err.message }, 'initial refresh failed'));
    this._timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.refreshMs);
    this._timer.unref();
  }

  stop() {
    clearInterval(this._timer);
  }

  /** Coalesces concurrent refreshes into one. */
  refresh() {
    if (!this._inflight) {
      this._inflight = this._doRefresh().finally(() => {
        this._inflight = null;
      });
    }
    return this._inflight;
  }

  async _doRefresh() {
    const results = await Promise.allSettled(this.upstreams.map((u) => u.listModels()));
    const next = new Map();

    results.forEach((result, i) => {
      const upstream = this.upstreams[i];

      if (result.status === 'rejected') {
        this.log.warn(
          { upstream: upstream.name, err: result.reason?.message },
          'model discovery failed; keeping last known models for this upstream',
        );
        for (const [id, route] of this.routes) {
          if (route.upstream === upstream) next.set(id, route);
        }
        return;
      }

      for (const upstreamModel of result.value) {
        const id = `${upstreamModel}${this.suffix}`;
        const existing = next.get(id);
        if (existing) {
          this.log.warn(
            { id, kept: existing.upstream.name, ignored: upstream.name },
            'duplicate model id across upstreams; first upstream in UPSTREAMS wins',
          );
          continue;
        }
        next.set(id, { upstream, upstreamModel });
      }
    });

    this.routes = next;
    this.ready = next.size > 0;
    this.lastRefreshAt = Date.now();
    this.log.info({ models: next.size }, 'model registry refreshed');
  }

  /** Returns { upstream, upstreamModel } or null. Refreshes once if the id is unknown. */
  async resolve(id) {
    let route = this.routes.get(id);
    if (!route && Date.now() - this.lastRefreshAt > RESOLVE_REFRESH_COOLDOWN_MS) {
      await this.refresh();
      route = this.routes.get(id);
    }
    return route ?? null;
  }

  /** OpenAI-style model objects for GET /v1/models. */
  list() {
    const created = Math.floor(this.lastRefreshAt / 1000);
    return [...this.routes.entries()].map(([id, route]) => ({
      id,
      object: 'model',
      created,
      owned_by: route.upstream.name,
    }));
  }
}

module.exports = { ModelRegistry };
