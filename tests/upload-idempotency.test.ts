/**
 * Upload idempotency (#109): a retried upload of the same bytes resolves to
 * the already registered asset instead of ingesting a duplicate.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { jpegFixture } from "./helpers/jpeg.ts";
import {
  assertNothingStored,
  assetCount,
  idempotencyKey,
  mediaEntries,
  stagingEntries,
  storedContentHash,
  upload,
  withWorld,
} from "./helpers/upload.ts";

test("a retried upload with the same idempotency key reuses the first asset", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    const key = idempotencyKey(bytes);
    const first = await upload(world.call, "szene.jpg", bytes, { idempotencyKey: key });
    assert.equal(first.status, 201);
    const firstBody = (await first.json()) as { assetId: string; classification: string; reused?: boolean };
    assert.equal(firstBody.reused, undefined);

    const second = await upload(world.call, "szene.jpg", bytes, { idempotencyKey: key });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { assetId: string; classification: string; reused?: boolean };
    assert.equal(secondBody.assetId, firstBody.assetId);
    assert.equal(secondBody.classification, firstBody.classification);
    assert.equal(secondBody.reused, true);

    assert.equal(assetCount(world), 1, "no duplicate ingest");
    assert.equal(mediaEntries(world).length, 1, "no second derivative directory");
    assert.deepEqual(stagingEntries(world), []);
  });
});

test("a retry with a red name is refused instead of reusing the green asset", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    const key = idempotencyKey(bytes);
    const first = await upload(world.call, "szene.jpg", bytes, { idempotencyKey: key });
    assert.equal(first.status, 201);
    const firstId = ((await first.json()) as { assetId: string }).assetId;

    const retry = await upload(world.call, "motiv-ROT-01.jpg", bytes, { idempotencyKey: key });
    assert.equal(retry.status, 403);
    assert.match(JSON.stringify(await retry.json()), /filename_forbidden/u);

    assert.equal(assetCount(world), 1, "the existing asset stays the only one");
    assert.equal(mediaEntries(world).length, 1, "no second derivative directory");
    assert.deepEqual(stagingEntries(world), []);
    assert.equal(world.repo.getAsset(firstId).classification, "green");
  });
});

test("a red-named retry never reads, parses or hashes the body", async () => {
  await withWorld(async (world) => {
    // Valid JPEG magic, then an APP0 segment that claims more bytes than the
    // file has: only reading/parsing the content can notice that.
    const broken = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const withKey = await upload(world.call, "motiv-ROT-01.jpg", broken, { idempotencyKey: idempotencyKey(broken) });
    const withoutKey = await upload(world.call, "motiv-ROT-01.jpg", broken);
    assert.equal(withKey.status, 403);
    assert.equal(withoutKey.status, 403);
    const withKeyBody = (await withKey.json()) as { error: { details: { reasonCode: string } } };
    const withoutKeyBody = (await withoutKey.json()) as { error: { details: { reasonCode: string } } };
    // The filename decision wins before any content read: a broken JPEG behind
    // a red name is refused as filename_forbidden, exactly like the upload
    // without a key, and never as jpeg_malformed.
    assert.equal(withKeyBody.error.details.reasonCode, "filename_forbidden");
    assert.equal(withKeyBody.error.details.reasonCode, withoutKeyBody.error.details.reasonCode);
    // A key that does not match the body is not even compared for a red name:
    // comparing it would mean hashing the body, which must not happen.
    const mismatched = await upload(world.call, "motiv-ROT-01.jpg", broken, {
      idempotencyKey: idempotencyKey(jpegFixture()),
    });
    assert.equal(mismatched.status, 403);
    assert.match(JSON.stringify(await mismatched.json()), /filename_forbidden/u);
    assertNothingStored(world);
  });
});

test("a retry only reuses assets from the upload volume", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    const key = idempotencyKey(bytes);
    // The same hash the upload stores: the sanitized derivative, not the raw
    // body. With the raw hash the lookup would miss for a second reason and the
    // test would stay green if the volume filter were deleted.
    const hash = storedContentHash(bytes);
    const exportVolume = world.repo.ensureVolume({ label: "Export", identity: "export:/archive", kind: "external" });
    const foreignId = world.repo.registerAsset({
      sourceVolumeId: exportVolume,
      relativePath: "/archive/foto.jpg",
      originalName: "foto.jpg",
      contentHash: hash,
      classification: "green",
      classificationReason: "no_labels",
    });

    const response = await upload(world.call, "szene.jpg", bytes, { idempotencyKey: key });
    assert.equal(response.status, 201, "the foreign-volume asset is not a retry match");
    const body = (await response.json()) as { assetId: string; reused?: boolean };
    assert.notEqual(body.assetId, foreignId);
    assert.equal(body.reused, undefined);
    assert.equal(assetCount(world), 2, "a new upload asset was created");
    const asset = world.repo.getAsset(body.assetId);
    assert.equal(asset.relativePath, null);
    const volumeId = asset.sourceVolumeId;
    assert.ok(volumeId);
    assert.equal(world.repo.getVolume(volumeId)?.identity, `upload:${world.config.dataDir}`);
  });
});

test("without an idempotency key the same bytes stay two assets", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    const first = await upload(world.call, "szene.jpg", bytes);
    const second = await upload(world.call, "szene.jpg", bytes);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstId = ((await first.json()) as { assetId: string }).assetId;
    const secondId = ((await second.json()) as { assetId: string }).assetId;
    assert.notEqual(firstId, secondId);
    assert.equal(assetCount(world), 2);
  });
});

test("different bytes under the same name stay separate assets", async () => {
  await withWorld(async (world) => {
    const firstBytes = jpegFixture({ width: 1440 });
    const secondBytes = jpegFixture({ width: 640 });
    assert.notDeepEqual(firstBytes, secondBytes);
    const first = await upload(world.call, "gleich.jpg", firstBytes, { idempotencyKey: idempotencyKey(firstBytes) });
    const second = await upload(world.call, "gleich.jpg", secondBytes, { idempotencyKey: idempotencyKey(secondBytes) });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const firstId = ((await first.json()) as { assetId: string }).assetId;
    const secondId = ((await second.json()) as { assetId: string }).assetId;
    assert.notEqual(firstId, secondId);
    assert.equal(assetCount(world), 2);
    assert.equal(world.repo.getAsset(firstId).originalName, "gleich.jpg");
    assert.equal(world.repo.getAsset(secondId).originalName, "gleich.jpg");
  });
});

test("an idempotency key that does not match the body is refused and stores nothing", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    const response = await upload(world.call, "szene.jpg", bytes, {
      idempotencyKey: idempotencyKey(jpegFixture({ width: 640 })),
    });
    assert.equal(response.status, 400);
    assert.match(JSON.stringify(await response.json()), /idempotency-key does not match/u);
    assertNothingStored(world);
  });
});

test("a malformed idempotency key is refused and stores nothing", async () => {
  await withWorld(async (world) => {
    const bytes = jpegFixture();
    for (const key of [
      "sha256-",
      "sha256-ABC",
      `sha256-${"a".repeat(63)}`,
      `sha256-${"A".repeat(64)}`,
      `md5-${"a".repeat(64)}`,
    ]) {
      const response = await upload(world.call, "szene.jpg", bytes, { idempotencyKey: key });
      assert.equal(response.status, 400, key);
      assert.match(JSON.stringify(await response.json()), /idempotency-key/u);
    }
    assertNothingStored(world);
  });
});
