import type { HTTPError } from "h3";

export interface PrerenderRoute {
  route: string;
  contents?: string;
  data?: ArrayBuffer;
  fileName?: string;
  error?: Partial<HTTPError>;
  linkedFrom?: string[];
  generateTimeMS?: number;
  skip?: boolean;
  contentType?: string;
  /**
   * The route was served from the incremental prerender cache instead of being
   * fetched and rendered in this run. Its artifact was reused from the previous
   * prerender round.
   */
  cached?: boolean;
}

/**
 * Options for the incremental prerender cache (`prerender.cache`).
 *
 * The cache persists successful routes together with their output hash and the
 * links they reference, so consecutive prerender runs against the same
 * project only render routes that are new, failed previously, invalidated, or
 * whose freshness key changed.
 */
export interface PrerenderCacheOptions {
  /**
   * Path of the cache manifest (JSON file).
   *
   * Defaults to `prerender-cache.json` inside `nitro.options.buildDir`
   * (`node_modules/.nitro` by default). Artifact bytes are stored
   * content-addressed in a `prerender-cache-blobs` directory next to the
   * manifest.
   *
   * Relative paths are resolved against `nitro.options.rootDir`.
   */
  file?: string;
  /**
   * Per-route freshness fingerprint.
   *
   * Return a stable value derived from the route's inputs (for example a hash
   * of the content or data files the page renders). When the returned value
   * differs from the one recorded in the previous run, the route is
   * re-rendered. Return `undefined` or `null` to leave the recorded key
   * unchanged.
   */
  getKey?: (route: string) => string | undefined | null | Promise<string | undefined | null>;
  /**
   * Routes whose content changed since the previous run.
   *
   * These routes are always re-rendered. When `propagate` is enabled (the
   * default), pages that link to them — recorded in the persisted link graph
   * — are re-rendered as well.
   */
  invalidate?: string[];
  /**
   * Re-render the pages that reference an invalidated route (direct link
   * parents from the persisted link graph). Defaults to `true`.
   */
  propagate?: boolean;
}
