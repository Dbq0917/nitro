import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile as fspWriteFile } from "node:fs/promises";
import { dirname, join, resolve } from "pathe";
import type { Nitro, PrerenderCacheOptions } from "nitro/types";
import { writeFile } from "../utils/fs.ts";

export const PRERENDER_CACHE_VERSION = 1;

export function hashContents(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * One successfully prerendered route as remembered between runs.
 */
export interface PrerenderCacheEntry {
  /** Route key (decoded, relative to `baseURL`). */
  route: string;
  /** Output file path relative to `output.publicDir`. */
  fileName: string;
  /** sha256 of the written artifact bytes. */
  hash: string;
  /** Response content type inferred/overridden while rendering. */
  contentType?: string;
  /** Routes linked from this page (persisted link graph edges). */
  links?: string[];
  /** Per-route freshness fingerprint from `prerender.cache.getKey`. */
  key?: string;
  /** Epoch milliseconds of the last successful render. */
  generatedAt: number;
}

export interface PrerenderCacheManifest {
  version: number;
  updatedAt: number;
  routes: Record<string, PrerenderCacheEntry>;
}

interface ResolvedCacheOptions {
  file: string;
  getKey: PrerenderCacheOptions["getKey"];
  invalidate: string[];
  propagate: boolean;
}

export interface RememberRouteInput {
  route: string;
  fileName: string;
  hash: string;
  contentType?: string;
  links: string[];
  key?: string;
  data: Buffer;
}

function decodeRoute(route: string): string {
  try {
    return decodeURI(route);
  } catch {
    return route;
  }
}

async function loadManifest(
  file: string,
  logger: Nitro["logger"]
): Promise<PrerenderCacheManifest> {
  const empty: PrerenderCacheManifest = {
    version: PRERENDER_CACHE_VERSION,
    updatedAt: 0,
    routes: {},
  };
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as PrerenderCacheManifest;
    if (
      parsed.version !== PRERENDER_CACHE_VERSION ||
      !parsed.routes ||
      typeof parsed.routes !== "object"
    ) {
      throw new Error(`Unsupported prerender cache version "${parsed.version}".`);
    }
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return empty;
    }
    logger.warn(
      `Ignoring unreadable prerender cache at \`${file}\`: ${(error as Error).message}. A full prerender will run.`
    );
    return empty;
  }
}

/**
 * Persistent incremental cache for prerendering.
 *
 * The manifest maps each generated route to its artifact metadata and the
 * link graph. Artifact bytes are stored content-addressed in a blob directory
 * next to the manifest, so a previous round's output can be restored even when
 * the output directory was cleaned between runs.
 */
export class PrerenderCache {
  readonly file: string;
  readonly blobDir: string;
  readonly options: ResolvedCacheOptions;
  readonly manifest: PrerenderCacheManifest;
  /** Routes that must be rendered in the current run. */
  readonly dirty = new Set<string>();
  /** Reverse link graph: route -> routes that link to it (direct parents). */
  readonly parentsOf = new Map<string, Set<string>>();
  cachedCount = 0;
  renderedCount = 0;

  private constructor(
    file: string,
    options: ResolvedCacheOptions,
    manifest: PrerenderCacheManifest
  ) {
    this.file = file;
    this.blobDir = join(dirname(file), "prerender-cache-blobs");
    this.options = options;
    this.manifest = manifest;
    this.buildGraph();
  }

  static async create(
    nitro: Nitro,
    rawOptions: boolean | PrerenderCacheOptions | undefined
  ): Promise<PrerenderCache | undefined> {
    if (!rawOptions) {
      return undefined;
    }
    const input = rawOptions === true ? {} : rawOptions;
    const file = input.file
      ? resolve(nitro.options.rootDir, input.file)
      : join(nitro.options.buildDir, "prerender-cache.json");
    const manifest = await loadManifest(file, nitro.logger);
    return new PrerenderCache(
      file,
      {
        file,
        getKey: input.getKey,
        invalidate: (input.invalidate ?? []).map(decodeRoute),
        propagate: input.propagate ?? true,
      },
      manifest
    );
  }

  get size(): number {
    return Object.keys(this.manifest.routes).length;
  }

  entry(route: string): PrerenderCacheEntry | undefined {
    return this.manifest.routes[route];
  }

  /** A route is reusable when it has a successful record and is not dirty. */
  canReuse(route: string): boolean {
    return !this.dirty.has(route) && !!this.manifest.routes[route];
  }

  /** Add routes known from the previous round (and their links) to the plan. */
  seedRoutes(routes: Set<string>): void {
    for (const entry of Object.values(this.manifest.routes)) {
      routes.add(entry.route);
      for (const link of entry.links ?? []) {
        routes.add(link);
      }
    }
  }

  /** Compute the routes that must be rendered: invalidated, key-changed, and their direct referrers. */
  async plan(routes: Set<string>): Promise<void> {
    for (const route of this.options.invalidate) {
      this.dirty.add(route);
    }

    if (this.options.getKey) {
      await Promise.all(
        [...routes].map(async (route) => {
          let key: string | undefined | null;
          try {
            key = await this.options.getKey!(route);
          } catch {
            // A failing key function must not block the build; render the route.
            this.dirty.add(route);
            return;
          }
          if (key != null && key !== this.manifest.routes[route]?.key) {
            this.dirty.add(route);
          }
        })
      );
    }

    if (this.options.propagate) {
      for (const dirtyRoute of [...this.dirty]) {
        for (const parent of this.parentsOf.get(dirtyRoute) ?? []) {
          this.dirty.add(parent);
        }
      }
    }
  }

  /** Whether the artifact currently on disk matches the recorded hash. */
  async isArtifactCurrent(publicDir: string, entry: PrerenderCacheEntry): Promise<boolean> {
    try {
      const data = await readFile(join(publicDir, entry.fileName));
      return hashContents(data) === entry.hash;
    } catch {
      return false;
    }
  }

  async readBlob(hash: string): Promise<Buffer | undefined> {
    try {
      return await readFile(join(this.blobDir, hash));
    } catch {
      return undefined;
    }
  }

  /** Restore a cached artifact to its output path (creates parent directories). */
  async restoreArtifact(filePath: string, data: Buffer): Promise<void> {
    await writeFile(filePath, data);
  }

  /** Record a successfully rendered route and persist its artifact blob. */
  async remember(input: RememberRouteInput): Promise<void> {
    const previous = this.manifest.routes[input.route];
    this.manifest.routes[input.route] = {
      route: input.route,
      fileName: input.fileName,
      hash: input.hash,
      contentType: input.contentType,
      links: input.links,
      key: input.key ?? previous?.key,
      generatedAt: Date.now(),
    };
    this.renderedCount++;
    await writeFile(join(this.blobDir, input.hash), input.data).catch(() => {
      // Blob storage is best-effort; the artifact was already written to publicDir.
    });
  }

  /** Drop a route's success record (failed or skipped routes are never cached). */
  forget(route: string): void {
    delete this.manifest.routes[route];
  }

  noteCached(): void {
    this.cachedCount++;
  }

  /** Persist the manifest atomically. */
  async flush(): Promise<void> {
    this.manifest.updatedAt = Date.now();
    await mkdir(dirname(this.file), { recursive: true });
    const temporaryFile = `${this.file}.tmp-${process.pid}`;
    await fspWriteFile(temporaryFile, JSON.stringify(this.manifest, null, 2), "utf8");
    await rename(temporaryFile, this.file);
  }

  private buildGraph(): void {
    for (const entry of Object.values(this.manifest.routes)) {
      for (const link of entry.links ?? []) {
        let parents = this.parentsOf.get(link);
        if (!parents) {
          parents = new Set<string>();
          this.parentsOf.set(link, parents);
        }
        parents.add(entry.route);
      }
    }
  }
}
