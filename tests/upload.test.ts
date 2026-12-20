import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { resolveConfig } from "../src/core/config.ts";
import { ReferenceProtectPlugin } from "../src/policy/reference-plugin.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { jpegFixture, testClassification } from "./helpers/jpeg.ts";
import { sanitizeUploadName } from "../src/ingest/upload.ts";
import { revalidateAsset } from "../src/ingest/ingest.ts";

const TOKEN = "upload-session-token";

type Database = ReturnType<typeof openDatabase>;

interface World {
  url: string;
  repo: Repository;
  db: Database;
  config: ReturnType<typeof resolveConfig>;
  call: (path: string, options?: RequestInit & { token?: string | null }) => Promise<Response>;
}

async function withWorld(
  run: (world: World) => Promise<void>,
  options: {
    /** `null` starts a server without upload configuration. */
    upload?: { plugin: ReferenceProtectPlugin; maxBytes?: number } | null;
    agentTokens?: Map<string, AgentToken>;
  } = {},
): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-upload-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const upload = options.upload === undefined ? { plugin: new ReferenceProtectPlugin(testClassification, false) } : options.upload;
  const running = await startAppServer({
    config,
    repo,
    sessionToken: TOKEN,
    ...(upload === null ? {} : { upload }),
    ...(options.agentTokens === undefined ? {} : { agentTokens: options.agentTokens }),
  });
  const call = (path: string, request: RequestInit & { token?: string | null } = {}) => {
    const { token = TOKEN, headers, ...rest } = request;
    return fetch(`${running.url}${path}`, {
      ...rest,
      headers: {
        ...(token === null ? {} : { "x-session-token": token }),
        ...(headers as Record<string, string> | undefined),
      },
    });
  };
  try {
    await run({ url: running.url, repo, db, config, call });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function upload(
  call: World["call"],
  name: string | null,
  body: Uint8Array,
  options: { contentType?: string; token?: string | null; bearer?: string } = {},
): Promise<Response> {
  const query = name === null ? "" : `?name=${encodeURIComponent(name)}`;
  const token = options.bearer === undefined ? options.token : null;
  return call(`/api/v1/assets/upload${query}`, {
    method: "POST",
    headers: {
      "content-type": options.contentType ?? "image/jpeg",
      ...(options.bearer === undefined ? {} : { authorization: `Bearer ${options.bearer}` }),
    },
    body: body as NonNullable<RequestInit["body"]>,
    ...(token === undefined ? {} : { token }),
  });
}

function assetCount(world: World): number {
  const row = world.db.prepare("SELECT COUNT(*) AS c FROM assets").get() as { c: number };
  return Number(row.c);
}

function mediaEntries(world: World): string[] {
  return existsSync(world.config.mediaDir) ? readdirSync(world.config.mediaDir) : [];
}

function stagingEntries(world: World): string[] {
  return existsSync(world.config.stagingDir) ? readdirSync(world.config.stagingDir) : [];
}

function assertNothingStored(world: World): void {
  assert.equal(assetCount(world), 0);
  assert.deepEqual(mediaEntries(world), []);
  assert.deepEqual(stagingEntries(world), []);
}

test("a JPEG upload becomes a checked archive asset with its own volume identity", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const body = (await response.json()) as { assetId: string; classification: string; reasonCode: string };
    assert.match(body.assetId, /^as_/u);
    assert.equal(body.classification, "green");

    const asset = world.repo.getAsset(body.assetId);
    assert.equal(asset.classification, "green");
    assert.equal(asset.originalName, "szene.jpg");
    assert.equal(asset.relativePath, null, "an upload has no revalidatable source path");
    assert.ok(asset.sourceVolumeId);
    const volume = world.repo.getVolume(asset.sourceVolumeId);
    assert.equal(volume?.label, "Upload");
    assert.equal(volume?.identity, `upload:${world.config.dataDir}`);

    const derivativeDir = join(world.config.mediaDir, body.assetId);
    assert.equal(readdirSync(derivativeDir).some((entry) => entry.endsWith(".jpg")), true);
    assert.deepEqual(stagingEntries(world), [], "the temporary copy is removed");

    const preview = await world.call(`/api/v1/media/${body.assetId}/preview`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/jpeg");
  });
});

test("an upload revalidates against the stored derivative hash, never a client path", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const asset = world.repo.getAsset(assetId);
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    assert.equal(
      asset.contentHash,
      createHash("sha256").update(readFileSync(derivativePath)).digest("hex"),
      "the stored hash describes the sanitized copy, the only remaining copy",
    );

    const plugin = new ReferenceProtectPlugin(testClassification, false);
    const options = { repo: world.repo, plugin, mediaDir: world.config.mediaDir };
    // A volume root that does not exist: an upload never touches a mount.
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };

    const unchanged = revalidateAsset(options, request);
    assert.equal(unchanged.status, "unchanged");
    assert.equal(unchanged.classification, "green");
    assert.equal(unchanged.reasonCode, "no_labels");
    assert.equal(unchanged.derivativeRevoked, false);

    writeFileSync(derivativePath, Buffer.from("manipulated derivative"));
    const changed = revalidateAsset(options, request);
    assert.equal(changed.status, "held");
    assert.equal(changed.reasonCode, "derivative_changed");
    assert.equal(world.repo.getAsset(assetId).classification, "unknown");

    unlinkSync(derivativePath);
    const missing = revalidateAsset(options, request);
    assert.equal(missing.status, "held");
    assert.equal(missing.reasonCode, "derivative_unreadable");
    assert.equal(existsSync(derivativeDir), true, "a held upload keeps its derivative directory");
  });
});

test("a second .jpg in the derivative directory is ambiguous and held", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    // An intact decoy copy next to the real file: export serves the first
    // entry, so a matching decoy must not vouch for a manipulated sibling.
    writeFileSync(join(derivativeDir, "decoy.jpg"), readFileSync(join(derivativeDir, derivativeName)));

    const outcome = revalidateAsset(
      { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir },
      { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") },
    );
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "derivative_changed");
    assert.equal(world.repo.getAsset(assetId).classification, "unknown");
  });
});

test("a held upload is restored from its history when the derivative is intact again", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    const original = readFileSync(derivativePath);
    const options = { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir };
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };
    const beforeHold = world.repo.getAsset(assetId);

    writeFileSync(derivativePath, Buffer.from("manipulated derivative"));
    const held = revalidateAsset(options, request);
    assert.equal(held.status, "held");
    assert.equal(world.repo.getAsset(assetId).classification, "unknown");

    writeFileSync(derivativePath, original);
    const restored = revalidateAsset(options, request);
    assert.equal(restored.status, "reclassified");
    assert.equal(restored.classification, "green");
    assert.equal(restored.reasonCode, "no_labels");
    const asset = world.repo.getAsset(assetId);
    assert.equal(asset.classification, "green");
    assert.equal(asset.classificationReason, "no_labels");
    assert.equal(asset.classificationVersion, beforeHold.classificationVersion, "the policy version comes back from history");
  });
});

test("recovery never restores a forbidden filename as green", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    const original = readFileSync(derivativePath);
    const options = { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir };
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };

    writeFileSync(derivativePath, Buffer.from("manipulated derivative"));
    assert.equal(revalidateAsset(options, request).status, "held");
    // The private register now names the asset with a forbidden marker; the
    // history still has a green decision for the same bytes.
    world.db.prepare("UPDATE assets SET original_name = ? WHERE id = ?").run("motiv-Rot.jpg", assetId);
    writeFileSync(derivativePath, original);

    const recovered = revalidateAsset(options, request);
    assert.equal(recovered.classification, "red");
    assert.equal(recovered.reasonCode, "filename_forbidden");
    assert.equal(world.repo.getAsset(assetId).classification, "red");
  });
});

test("a held upload without history is re-evaluated by the plugin", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    const original = readFileSync(derivativePath);
    const options = { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir };
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };

    writeFileSync(derivativePath, Buffer.from("manipulated derivative"));
    assert.equal(revalidateAsset(options, request).status, "held");
    world.db.prepare("DELETE FROM asset_versions WHERE asset_id = ?").run(assetId);
    writeFileSync(derivativePath, original);

    const recovered = revalidateAsset(options, request);
    assert.equal(recovered.status, "reclassified");
    assert.equal(recovered.classification, "green");
    assert.equal(recovered.reasonCode, "no_labels");
  });
});

test("a failing plugin never turns a held upload green", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    const original = readFileSync(derivativePath);
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };

    writeFileSync(derivativePath, Buffer.from("manipulated derivative"));
    revalidateAsset(
      { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir },
      request,
    );
    writeFileSync(derivativePath, original);

    const broken = {
      id: "broken",
      version: "1",
      evaluate: () => {
        throw new Error("plugin failed");
      },
    };
    const outcome = revalidateAsset({ repo: world.repo, plugin: broken, mediaDir: world.config.mediaDir }, request);
    assert.equal(outcome.status, "held");
    assert.equal(outcome.reasonCode, "policy_unavailable");
    assert.equal(world.repo.getAsset(assetId).classification, "unknown");
  });
});

test("an upload without a stored hash, an empty derivative or a path-like id stays held", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "szene.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const { assetId } = (await response.json()) as { assetId: string };
    const derivativeDir = join(world.config.mediaDir, assetId);
    const derivativeName = readdirSync(derivativeDir).find((entry) => entry.endsWith(".jpg"));
    assert.ok(derivativeName);
    const derivativePath = join(derivativeDir, derivativeName);
    const options = { repo: world.repo, plugin: new ReferenceProtectPlugin(testClassification, false), mediaDir: world.config.mediaDir };
    const request = { assetId, volumeRoot: join(world.config.dataDir, "not-mounted") };

    world.db.prepare("UPDATE assets SET content_hash = NULL WHERE id = ?").run(assetId);
    const noHash = revalidateAsset(options, request);
    assert.equal(noHash.status, "held");
    assert.equal(noHash.reasonCode, "derivative_unreadable");

    world.db.prepare("UPDATE assets SET content_hash = ? WHERE id = ?").run(createHash("sha256").update(Buffer.alloc(0)).digest("hex"), assetId);
    writeFileSync(derivativePath, Buffer.alloc(0));
    const empty = revalidateAsset(options, request);
    assert.equal(empty.status, "held");
    assert.equal(empty.reasonCode, "derivative_unreadable");

    // A registered id with a path component must never resolve outside the
    // media directory, even when the target exists and its hash matches.
    const outside = join(world.config.dataDir, "escape.jpg");
    writeFileSync(outside, jpegFixture());
    const outsideHash = createHash("sha256").update(readFileSync(outside)).digest("hex");
    const volumeId = world.repo.ensureVolume({ label: "Upload", identity: `upload:${world.config.dataDir}`, kind: "other" });
    const evilId = "as_../../escape";
    world.repo.registerAsset({
      id: evilId,
      sourceVolumeId: volumeId,
      relativePath: null,
      contentHash: outsideHash,
      classification: "green",
    });
    const escaped = revalidateAsset(options, { assetId: evilId, volumeRoot: join(world.config.dataDir, "not-mounted") });
    assert.equal(escaped.status, "held");
    assert.equal(escaped.reasonCode, "derivative_unreadable");
  });
});

test("the client name is metadata only: traversal never becomes a filesystem path", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "../../etc/passwd.jpg", jpegFixture());
    assert.equal(response.status, 201);
    const body = (await response.json()) as { assetId: string };
    const asset = world.repo.getAsset(body.assetId);
    assert.equal(asset.originalName, "passwd.jpg");
    assert.equal(String(asset.relativePath).includes(".."), false);
    assert.equal(existsSync(join(world.config.dataDir, "etc")), false);

    // NUL, control characters and backslashes neither crash nor reach the register.
    const weird = await upload(world.call, "a\u0000b\\c\u001f.jpg", jpegFixture());
    assert.equal(weird.status, 201);
    const weirdAsset = world.repo.getAsset(((await weird.json()) as { assetId: string }).assetId);
    assert.equal(weirdAsset.originalName, "c.jpg");
  });
});

test("red filenames are refused without a partial asset", async () => {
  await withWorld(async (world) => {
    const red = await upload(world.call, "motiv-ROT-01.jpg", jpegFixture());
    assert.equal(red.status, 403);
    assert.match(JSON.stringify(await red.json()), /filename_forbidden/u);
    assertNothingStored(world);
  });
});

test("an unlabeled hold keeps every upload unknown", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "harmlos.jpg", jpegFixture());
    assert.equal(response.status, 403);
    assert.match(JSON.stringify(await response.json()), /unlabeled_held/u);
    assertNothingStored(world);
  }, { upload: { plugin: new ReferenceProtectPlugin(testClassification, true) } });
});

test("wrong MIME and non-JPEG content are refused cleanly", async () => {
  await withWorld(async (world) => {
    const wrongMime = await upload(world.call, "bild.jpg", jpegFixture(), { contentType: "image/png" });
    assert.equal(wrongMime.status, 400);
    assert.match(JSON.stringify(await wrongMime.json()), /image\/jpeg/u);

    const notJpeg = await upload(world.call, "bild.jpg", Buffer.from("GIF89a not a jpeg"));
    assert.equal(notJpeg.status, 400);
    assert.match(JSON.stringify(await notJpeg.json()), /not a JPEG/u);

    assertNothingStored(world);
  });
});

test("the size cap applies to the declared length and to a streamed body", async () => {
  await withWorld(async (world) => {
    const tooBig = await upload(world.call, "gross.jpg", jpegFixture());
    assert.equal(tooBig.status, 400);
    assert.match(JSON.stringify(await tooBig.json()), /size limit/u);

    // Chunked (no Content-Length): the stream is drained and discarded past the cap.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 3; index += 1) controller.enqueue(new Uint8Array(40));
        controller.close();
      },
    });
    const streamed = await world.call("/api/v1/assets/upload?name=stream.jpg", {
      method: "POST",
      headers: { "content-type": "image/jpeg" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    assert.equal(streamed.status, 400);
    assert.match(JSON.stringify(await streamed.json()), /size limit/u);

    assertNothingStored(world);
  }, { upload: { plugin: new ReferenceProtectPlugin(testClassification, false), maxBytes: 100 } });
});

test("an invalid configured cap is refused instead of disabling the limit", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "bild.jpg", jpegFixture());
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(await response.json()), /size limit is invalid/u);
    assertNothingStored(world);
  }, { upload: { plugin: new ReferenceProtectPlugin(testClassification, false), maxBytes: Number.NaN } });
});

test("upload needs a session and rejects an agent token even with every capability", async () => {
  const agents = new Map<string, AgentToken>([
    ["full-agent", { capabilities: ["draft:read", "comment:write", "suggest:write", "archive:read", "archive:propose", "archive:sync", "draft:propose"] }],
  ]);
  await withWorld(async (world) => {
    const anonymous = await upload(world.call, "bild.jpg", jpegFixture(), { token: null });
    assert.equal(anonymous.status, 401);
    const agent = await upload(world.call, "bild.jpg", jpegFixture(), { bearer: "full-agent" });
    assert.equal(agent.status, 403);
    assert.match(JSON.stringify(await agent.json()), /agent may not/u);
    assertNothingStored(world);
  }, { agentTokens: agents });
});

test("a malformed JPEG is held by the pipeline and leaves nothing behind", async () => {
  await withWorld(async (world) => {
    // Valid magic, broken segments: the magic check passes, the sanitizer refuses.
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("not really a jpeg")]);
    const response = await upload(world.call, "kaputt.jpg", broken);
    assert.equal(response.status, 403);
    assert.match(JSON.stringify(await response.json()), /jpeg_malformed/u);
    assertNothingStored(world);
  });
});

test("the stored name always claims JPEG, whatever the client sent", () => {
  assert.equal(sanitizeUploadName("bild.png"), "bild.jpg");
  assert.equal(sanitizeUploadName("bild.JPEG"), "bild.jpg");
  assert.equal(sanitizeUploadName("ohne-endung"), "ohne-endung.jpg");
  assert.equal(sanitizeUploadName(""), "upload.jpg");
});

test("a failure after the derivative is written removes the whole asset directory", async () => {
  await withWorld(async (world) => {
    const realRegister = world.repo.registerAsset.bind(world.repo);
    (world.repo as unknown as { registerAsset: () => never }).registerAsset = () => {
      throw new Error("register failed");
    };
    const response = await upload(world.call, "bild.jpg", jpegFixture());
    assert.equal(response.status, 500);
    assert.deepEqual(mediaEntries(world), [], "no orphaned derivative directory");
    assert.deepEqual(stagingEntries(world), []);
    world.repo.registerAsset = realRegister;

    // ensureVolume failing after the write is covered by the same try.
    (world.repo as unknown as { ensureVolume: () => never }).ensureVolume = () => {
      throw new Error("volume failed");
    };
    const second = await upload(world.call, "bild.jpg", jpegFixture());
    assert.equal(second.status, 500);
    assert.deepEqual(mediaEntries(world), []);
    assert.deepEqual(stagingEntries(world), []);
  });
});

test("cookie-authenticated upload needs CSRF and a matching Origin", async () => {
  await withWorld(async (world) => {
    const page = await fetch(`${world.url}/`);
    assert.equal(page.status, 200);
    const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const html = await page.text();
    const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(html)?.[1];
    assert.ok(csrf);
    const headers = { "content-type": "image/jpeg", cookie, origin: world.url };

    const noCsrf = await fetch(`${world.url}/api/v1/assets/upload?name=bild.jpg`, {
      method: "POST", headers, body: jpegFixture(),
    });
    assert.equal(noCsrf.status, 403);

    const wrongOrigin = await fetch(`${world.url}/api/v1/assets/upload?name=bild.jpg`, {
      method: "POST",
      headers: { ...headers, origin: "http://evil.example", "x-csrf-token": csrf },
      body: jpegFixture(),
    });
    assert.equal(wrongOrigin.status, 403);

    const accepted = await fetch(`${world.url}/api/v1/assets/upload?name=bild.jpg`, {
      method: "POST",
      headers: { ...headers, "x-csrf-token": csrf },
      body: jpegFixture(),
    });
    assert.equal(accepted.status, 201, await accepted.text());
  });
});

test("upload is disabled without a configured policy", async () => {
  await withWorld(async (world) => {
    const disabled = await upload(world.call, "bild.jpg", jpegFixture());
    assert.equal(disabled.status, 503);
    assert.match(JSON.stringify(await disabled.json()), /not configured/u);
    assertNothingStored(world);
  }, { upload: null });
});

test("cookie-authenticated upload needs the CSRF token and a matching Origin", async () => {
  await withWorld(async (world) => {
    const page = await fetch(`${world.url}/`);
    assert.equal(page.status, 200);
    const html = await page.text();
    const csrf = /<meta name="csrf-token" content="([^"]+)">/u.exec(html)?.[1];
    const cookie = String(page.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.ok(csrf, "the page carries the CSRF token");
    assert.ok(cookie.startsWith("igplan_session="));
    const origin = new URL(world.url).origin;
    const post = (headers: Record<string, string>) => fetch(`${world.url}/api/v1/assets/upload`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "image/jpeg", ...headers },
      body: jpegFixture(),
    });

    assert.equal((await post({})).status, 403, "no CSRF token");
    assert.equal((await post({ "x-csrf-token": csrf, origin: "https://evil.example" })).status, 403, "wrong Origin");
    const ok = await post({ "x-csrf-token": csrf });
    assert.equal(ok.status, 201, await ok.clone().text());
  });
});

test("a malformed JPEG is held and leaves no partial asset", async () => {
  await withWorld(async (world) => {
    const broken = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const response = await upload(world.call, "kaputt.jpg", broken);
    assert.equal(response.status, 403);
    assert.match(JSON.stringify(await response.json()), /jpeg_malformed|held/u);
    assertNothingStored(world);
  });
});

test("the stored name always claims JPEG, whatever the client sent", async () => {
  await withWorld(async (world) => {
    const response = await upload(world.call, "bild.png", jpegFixture());
    assert.equal(response.status, 201);
    const asset = world.repo.getAsset(((await response.json()) as { assetId: string }).assetId);
    assert.equal(asset.originalName, "bild.jpg");
  });
});

test("a failure after the derivative is written leaves no orphaned asset directory", async () => {
  await withWorld(async (world) => {
    const original = world.repo.ensureVolume.bind(world.repo);
    world.repo.ensureVolume = () => {
      throw new Error("volume registration failed");
    };
    try {
      const response = await upload(world.call, "bild.jpg", jpegFixture());
      assert.equal(response.status, 500);
    } finally {
      world.repo.ensureVolume = original;
    }
    assertNothingStored(world);
  });
});
