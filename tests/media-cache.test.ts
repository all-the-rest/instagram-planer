import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  allowedMediaHost, cachedMedia, MEDIA_CACHE_DIR, resetMediaCacheFailures, sniffImageType, validMediaId,
} from "../src/archive/media-cache.ts";
import { resolveConfig } from "../src/core/config.ts";
import { jpegFixture } from "./helpers/jpeg.ts";
import { FakeMetaGraph } from "./harness/meta-graph-mock.ts";

const MEDIA_ID = "17900000000000001";
const OTHER_ID = "17900000000000002";
const IMAGE_URL = "https://scontent.cdninstagram.com/v/image.jpg";

function fixture(): {
  config: ReturnType<typeof resolveConfig>;
  graph: FakeMetaGraph;
  dir: string;
  fetches: string[];
  fetchFn: typeof fetch;
  close: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "igplan-media-cache-"));
  const config = resolveConfig({ dataDir: join(dir, "data"), create: true });
  const graph = new FakeMetaGraph();
  // Node reads answer a flat object, exactly like Meta's GET /{id}.
  graph.onNode(`/${MEDIA_ID}`, {
    id: MEDIA_ID, media_url: IMAGE_URL, media_type: "IMAGE",
  });
  graph.onNode(`/${OTHER_ID}`, {
    id: OTHER_ID, media_url: "https://scontent.cdninstagram.com/v/other.jpg", media_type: "IMAGE",
  });
  const fetches: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    fetches.push(String(input));
    return new Response(jpegFixture({ width: 640, height: 640 }), {
      status: 200,
      headers: { "content-type": "image/jpeg" },
    });
  }) as typeof fetch;
  return { config, graph, dir, fetches, fetchFn, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("media cache reads the flat node shape once and reuses the local file", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    const first = await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID);
    assert.ok(first !== null);
    assert.equal(first.fromCache, false);
    assert.equal(first.contentType, "image/jpeg");
    assert.equal(f.graph.calls.length, 1);
    assert.equal(f.graph.calls[0]?.path, `/${MEDIA_ID}`);
    assert.equal(f.fetches.length, 1);
    const path = join(f.config.dataDir, MEDIA_CACHE_DIR, MEDIA_ID + ".bin");
    assert.equal(first.path, path);
    assert.ok(existsSync(path));
    assert.ok(readFileSync(path).length > 0);

    const second = await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID);
    assert.ok(second !== null);
    assert.equal(second.fromCache, true);
    assert.equal(f.graph.calls.length, 1, "a cached file never calls the graph again");
    assert.equal(f.fetches.length, 1);
  } finally {
    f.close();
  }
});

test("media cache refuses unknown ids, foreign hosts, oversized and non-image bytes", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, "../../etc/passwd"), null);
    assert.equal(f.graph.calls.length, 0, "an invalid id never reaches the graph");

    f.graph.onNode(`/${MEDIA_ID}`, { id: MEDIA_ID, media_url: "https://evil.example/image.jpg" });
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID), null);
    assert.equal(f.fetches.length, 0, "a non-Instagram URL is never fetched");
  } finally {
    f.close();
  }

  resetMediaCacheFailures();
  const big = fixture();
  try {
    // The running limit stops the read, not a post-hoc arrayBuffer check.
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(4));
      },
    });
    const streamFetch = (async () => new Response(endless, { status: 200 })) as typeof fetch;
    assert.equal(await cachedMedia({ config: big.config, graph: big.graph, fetchFn: streamFetch, maxBytes: 10 }, MEDIA_ID), null);
    assert.ok(pulls < 100, `the stream is cancelled early, pulled ${pulls} chunks`);
    assert.equal(existsSync(join(big.config.dataDir, MEDIA_CACHE_DIR, MEDIA_ID + ".bin")), false);
  } finally {
    big.close();
  }

  resetMediaCacheFailures();
  const text = fixture();
  try {
    const fetchFn = (async () => new Response(Buffer.from("not an image"), { status: 200 })) as typeof fetch;
    assert.equal(await cachedMedia({ config: text.config, graph: text.graph, fetchFn }, MEDIA_ID), null);
  } finally {
    text.close();
  }
});

test("media cache degrades to null on graph and network failures, and remembers them briefly", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    f.graph.failGet(`/${MEDIA_ID}`, new Error("graph down"));
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID), null);
    const calls = f.graph.calls.length;
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID), null);
    assert.equal(f.graph.calls.length, calls, "a recent failure is not retried on every render");

    const failingFetch = (async () => { throw new Error("offline"); }) as typeof fetch;
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: failingFetch }, OTHER_ID), null);
  } finally {
    f.close();
  }
});

test("the cache directory stays bounded: oldest files are evicted, the new file never", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    const first = await cachedMedia({ config: f.config, graph: f.graph, fetchFn: f.fetchFn }, MEDIA_ID);
    assert.ok(first !== null);
    // A second file with a budget far below both files evicts the older one;
    // the file just written is never deleted, even when it alone exceeds it.
    const second = await cachedMedia(
      { config: f.config, graph: f.graph, fetchFn: f.fetchFn, maxTotalBytes: 1 },
      OTHER_ID,
    );
    assert.ok(second !== null);
    const files = readdirSync(join(f.config.dataDir, MEDIA_CACHE_DIR));
    assert.ok(files.includes(OTHER_ID + ".bin"));
    assert.equal(files.includes(MEDIA_ID + ".bin"), false);
  } finally {
    f.close();
  }
});

test("aborted temporary files are evicted together with the cache", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    const directory = join(f.config.dataDir, MEDIA_CACHE_DIR);
    mkdirSync(directory, { recursive: true });
    // A crash between write and rename leaves the half-written file behind.
    const temporary = join(directory, MEDIA_ID + ".bin.00000000-0000-4000-8000-000000000000.tmp");
    writeFileSync(temporary, "partial");
    const cached = await cachedMedia(
      { config: f.config, graph: f.graph, fetchFn: f.fetchFn, maxTotalBytes: 1 },
      MEDIA_ID,
    );
    assert.ok(cached !== null);
    assert.equal(existsSync(temporary), false);
    assert.ok(existsSync(join(directory, MEDIA_ID + ".bin")));
  } finally {
    f.close();
  }
});

test("the CDN transfer is bounded: no redirects, declared size over the limit refused", async () => {
  resetMediaCacheFailures();
  const f = fixture();
  try {
    let seen: RequestInit | undefined;
    const redirecting = (async (_input: string | URL | Request, init?: RequestInit) => {
      seen = init;
      throw new TypeError("unexpected redirect");
    }) as typeof fetch;
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: redirecting }, MEDIA_ID), null);
    assert.equal(seen?.redirect, "error");

    const declaredTooBig = (async () => new Response(jpegFixture({ width: 8, height: 8 }), {
      status: 200,
      headers: { "content-length": String(64 * 1024 * 1024) },
    })) as typeof fetch;
    assert.equal(await cachedMedia({ config: f.config, graph: f.graph, fetchFn: declaredTooBig }, OTHER_ID), null);
    assert.equal(existsSync(join(f.config.dataDir, MEDIA_CACHE_DIR, OTHER_ID + ".bin")), false);
  } finally {
    f.close();
  }
});

test("media host allowlist and image sniffing stay narrow", () => {
  assert.equal(allowedMediaHost("scontent.cdninstagram.com"), true);
  assert.equal(allowedMediaHost("instagram.fxyz1-1.fna.fbcdn.net"), true);
  assert.equal(allowedMediaHost("cdninstagram.com"), true);
  assert.equal(allowedMediaHost("cdninstagram.com.evil.example"), false);
  assert.equal(allowedMediaHost("evil.example"), false);
  assert.equal(validMediaId("17900000000000001"), true);
  assert.equal(validMediaId("../secret"), false);
  assert.equal(validMediaId(""), false);
  assert.equal(sniffImageType(jpegFixture({ width: 8, height: 8 })), "image/jpeg");
  assert.equal(sniffImageType(Buffer.from("plain text")), null);
});
