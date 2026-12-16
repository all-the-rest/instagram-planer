import { strict as assert } from "node:assert";
import { test } from "node:test";
import { formatLocal, localToUtc } from "../src/core/time.ts";

test("normal local time converts to UTC", () => {
  const result = localToUtc("2026-12-16T18:00");
  assert.equal(result.issue, "ok");
  assert.equal(result.utc?.toISOString(), "2026-12-16T17:00:00.000Z");
  assert.equal(formatLocal(result.utc as Date), "2026-12-16T18:00");
});

test("summer local time uses CEST", () => {
  const result = localToUtc("2026-07-01T12:00");
  assert.equal(result.issue, "ok");
  assert.equal(result.utc?.toISOString(), "2026-07-01T10:00:00.000Z");
});

test("DST fold is ambiguous and yields both candidates", () => {
  // Europe/Vienna: 2026-10-25 03:00 CEST -> 02:00 CET, so 02:30 exists twice.
  const result = localToUtc("2026-10-25T02:30");
  assert.equal(result.issue, "ambiguous");
  assert.equal(result.candidates.length, 2);
  assert.notEqual(result.candidates[0]?.toISOString(), result.candidates[1]?.toISOString());
});

test("DST gap is nonexistent", () => {
  // 2026-03-29 02:00 CET -> 03:00 CEST: 02:30 never happens.
  const result = localToUtc("2026-03-29T02:30");
  assert.equal(result.issue, "nonexistent");
  assert.equal(result.utc, undefined);
});
