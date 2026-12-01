import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "pathe";
import { copyPublicAssets, createNitro, prepare, prerender } from "nitro/builder";
import type { PrerenderCacheOptions, PrerenderRoute } from "nitro/types";
import { afterAll, describe, expect, it } from "vitest";

const fixtureDir = fileURLToPath(new URL("./incremental-fixture", import.meta.url));
const fixtureServer = join(fixtureDir, "server.ts");
const originalServerSource = await readFile(fixtureServer, "utf8");

const ROUTES = ["/", "/articles/one", "/articles/two", "/about", "/broken"] as const;
const SUCCESS_ROUTES = ["/", "/articles/one", "/articles/two", "/about"] as const;

interface RouteEvent {
  round: number;
  route: string;
  cached: boolean;
  status?: number;
}

interface RoundOptions {
  tmpDir: string;
  round: number;
  events: RouteEvent[];
  cache?: PrerenderCacheOptions;
  cacheDisabled?: boolean;
}

async function readManifest(cacheFile: string) {
  return JSON.parse(await readFile(cacheFile, "utf8")) as {
    version: number;
    routes: Record<
      string,
      { fileName: string; hash: string; links?: string[]; generatedAt: number }
    >;
  };
}

/**
 * Runs one full prerender round against the shared output directory. Like a real
 * second `nitro build`, `prepare` wipes the output directory first; the cache
 * lives next to it and restores reused artifacts.
 */
async function runRound(options: RoundOptions): Promise<void> {
  const outDir = join(options.tmpDir, "out");
  const nitro = await createNitro({
    rootDir: fixtureDir,
    preset: "static",
    output: { dir: outDir },
    prerender: {
      crawlLinks: true,
      concurrency: 1,
      failOnError: false,
      routes: [...ROUTES],
      ...(options.cacheDisabled
        ? { cache: false as const }
        : options.cache
          ? { cache: options.cache }
          : {}),
    },
  });

  nitro.hooks.hook("prerender:route", (route: PrerenderRoute) => {
    options.events.push({
      round: options.round,
      route: route.route,
      cached: route.cached === true,
      status: route.error?.status,
    });
  });

  try {
    await prepare(nitro);
    await copyPublicAssets(nitro);
    await prerender(nitro);
  } finally {
    await nitro.close();
  }
}

describe("prerender incremental cache", () => {
  const tmpDirs: string[] = [];

  afterAll(async () => {
    await writeFile(fixtureServer, originalServerSource);
    await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("runs two rounds and only renders the changed routes and their referrers", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "nitro-prerender-incremental-"));
    tmpDirs.push(tmpDir);
    const cacheFile = join(tmpDir, "prerender-cache.json");
    const outDir = join(tmpDir, "out");
    const events: RouteEvent[] = [];

    // Round 1: cold cache — every route is rendered, the failing one included.
    await runRound({ tmpDir, round: 1, events, cache: { file: cacheFile } });

    const round1 = events.filter((event) => event.round === 1);
    expect(round1.map((event) => event.route).sort()).toEqual([...ROUTES].sort());
    expect(round1.every((event) => !event.cached)).toBe(true);
    expect(round1.find((event) => event.route === "/broken")?.status).toBe(500);

    const manifest1 = await readManifest(cacheFile);
    expect(Object.keys(manifest1.routes).sort()).toEqual([...SUCCESS_ROUTES].sort());
    expect(manifest1.routes["/"]?.links).toEqual(
      expect.arrayContaining(["/articles/one", "/articles/two", "/about"])
    );

    // The edited article's source changes; the next round rebuilds the worker.
    const mutatedSource = originalServerSource.replace('"Article One"', '"Article One Updated"');
    expect(mutatedSource).not.toBe(originalServerSource);
    await writeFile(fixtureServer, mutatedSource);

    try {
      // Round 2: the content layer reports `/articles/one` changed; the persisted
      // link graph marks the home page (which links to the article) affected.
      // The output dir is cleaned by `prepare`, so unchanged pages are restored
      // from the cache instead of being rendered.
      await runRound({
        tmpDir,
        round: 2,
        events,
        cache: { file: cacheFile, invalidate: ["/articles/one"] },
      });

      const round2 = events.filter((event) => event.round === 2);
      const renderedRound2 = round2.filter((event) => !event.cached).map((event) => event.route);
      const cachedRound2 = round2.filter((event) => event.cached).map((event) => event.route);

      // Only the edited article, its referring index and the still-failing
      // route are rendered; every other page is reused from the previous round.
      expect(renderedRound2.sort()).toEqual(["/", "/articles/one", "/broken"]);
      expect(cachedRound2.sort()).toEqual(["/about", "/articles/two"]);
      expect(round2.find((event) => event.route === "/broken")?.status).toBe(500);

      const articleOne = await readFile(join(outDir, "public/articles/one/index.html"), "utf8");
      const home = await readFile(join(outDir, "public/index.html"), "utf8");
      const articleTwo = await readFile(join(outDir, "public/articles/two/index.html"), "utf8");
      const about = await readFile(join(outDir, "public/about/index.html"), "utf8");
      expect(articleOne).toContain("Article One Updated");
      expect(home).toContain("Article One Updated");
      expect(articleTwo).toContain("Article Two");
      expect(articleTwo).not.toContain("Updated");
      expect(about).toContain("About page");

      const manifest2 = await readManifest(cacheFile);
      // Failed routes are never recorded as generated.
      expect(Object.keys(manifest2.routes).sort()).toEqual([...SUCCESS_ROUTES].sort());
      expect(manifest2.routes["/broken"]).toBeUndefined();
      // Changed routes got new hashes; reused routes kept theirs.
      expect(manifest2.routes["/articles/one"]?.hash).not.toBe(
        manifest1.routes["/articles/one"]?.hash
      );
      expect(manifest2.routes["/"]?.hash).not.toBe(manifest1.routes["/"]?.hash);
      expect(manifest2.routes["/articles/two"]?.hash).toBe(manifest1.routes["/articles/two"]?.hash);
      expect(manifest2.routes["/"]?.links).toEqual(
        expect.arrayContaining(["/articles/one", "/articles/two", "/about"])
      );
    } finally {
      await writeFile(fixtureServer, originalServerSource);
    }
  }, 180_000);

  it("renders every route on every round when the cache is disabled", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "nitro-prerender-no-cache-"));
    tmpDirs.push(tmpDir);
    const events: RouteEvent[] = [];

    await runRound({ tmpDir, round: 1, events, cacheDisabled: true });
    await runRound({ tmpDir, round: 2, events, cacheDisabled: true });

    const round2 = events.filter((event) => event.round === 2);
    expect(round2).toHaveLength(ROUTES.length);
    expect(round2.every((event) => !event.cached)).toBe(true);

    const outDir = join(tmpDir, "out");
    await expect(
      readFile(join(outDir, "public/articles/one/index.html"), "utf8")
    ).resolves.toContain("Article One");
  }, 180_000);
});
