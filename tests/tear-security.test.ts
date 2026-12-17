/**
 * tear property tests for security-critical pure functions.
 *
 * The invariant checked here is the capability-id boundary of the per-job
 * image server: an id is the only thing a tunnel request can name, so an
 * accepted id must never contain a path separator, a dot, an uppercase
 * variant or any other byte outside lowercase hex.
 */
import assert from "node:assert/strict";
import { propTest } from "@anomaly/tear/pbt/node";
import { gen, property } from "@anomaly/tear/pbt";
import { canonicalPayload, type ApprovalPayload } from "../src/approval/approve.ts";
import { isValidImageId } from "../src/transport/image-server.ts";
import { isValidRouteName, newRouteName, OAUTH_ROUTE } from "../src/transport/tunnel.ts";

const ADVERSARIAL_ALPHABET = "0123456789abcdefABCDEF/.\u0000-_: mjpg";

const adversarialString = gen.stringOf(gen.constantFrom(...ADVERSARIAL_ALPHABET.split("")), {
  minLength: 0,
  maxLength: 80,
});

propTest("isValidImageId accepts only exactly 64 lowercase hex characters", () => {
  return property(adversarialString, (candidate) => {
    if (!isValidImageId(candidate)) return;
    assert.equal(candidate.length, 64, `accepted id of length ${candidate.length}: ${JSON.stringify(candidate)}`);
    assert.match(candidate, /^[0-9a-f]+$/, `accepted id with a non-lowercase-hex character: ${JSON.stringify(candidate)}`);
  });
});

propTest("isValidImageId rejects case and path variants of a valid id", () => {
  const hexChar = gen.constantFrom("0", "1", "9", "a", "f");
  return property(gen.stringOf(hexChar, { minLength: 64, maxLength: 64 }), (id) => {
    assert.equal(isValidImageId(id), true, "64 lowercase hex characters must be accepted");
    if (id.toUpperCase() !== id) {
      assert.equal(isValidImageId(id.toUpperCase()), false, "an uppercase variant with a letter must never be accepted");
    }
    assert.equal(isValidImageId(`/m/${id}.jpg`), false, "the URL path is not an id");
    assert.equal(isValidImageId(`${id} `), false, "trailing whitespace must never be accepted");
    assert.equal(isValidImageId(`../${id}`), false, "a traversal prefix must never be accepted");
  });
});

propTest("isValidRouteName accepts only the fixed OAuth label or one igp- DNS label", () => {
  return property(adversarialString, (candidate) => {
    if (!isValidRouteName(candidate)) return;
    assert.ok(
      candidate === OAUTH_ROUTE || /^igp-[0-9a-f]{16}$/.test(candidate),
      `accepted route name outside the allowlist: ${JSON.stringify(candidate)}`,
    );
  });
});

propTest("a freshly generated route name is always valid and never the OAuth label", () => {
  return property(gen.int({ min: 0, max: 1_000 }), () => {
    const name = newRouteName();
    assert.equal(isValidRouteName(name), true, `generated route name rejected: ${name}`);
    assert.notEqual(name, OAUTH_ROUTE);
  });
});

// --- Approval payload binding -------------------------------------------------

type ApprovalInput = Omit<ApprovalPayload, "v">;

const nullableString = gen.oneOf(gen.constant(null), gen.string({ maxLength: 8 }));

const personGen = gen.record({
  handle: gen.string({ maxLength: 8 }),
  role: gen.string({ maxLength: 8 }),
  assetId: gen.oneOf(gen.constant(null), gen.string({ maxLength: 6 })),
  x: gen.oneOf(gen.constant(null), gen.int({ min: -100, max: 100 })),
  y: gen.oneOf(gen.constant(null), gen.int({ min: -100, max: 100 })),
});

const approvalGen = gen.record({
  draftId: gen.string({ maxLength: 8 }),
  revision: gen.int({ min: 0, max: 1000 }),
  accountId: gen.string({ maxLength: 8 }),
  mediaHashes: gen.array(gen.string({ maxLength: 8 })),
  caption: gen.string({ maxLength: 20 }),
  altTexts: gen.array(gen.string({ maxLength: 8 })),
  people: gen.array(personGen),
  format: gen.constantFrom("feed_image", "carousel", "story"),
  scheduleLocal: nullableString,
  scheduleUtc: nullableString,
  policyState: gen.constantFrom("ok", "yellow", "unknown"),
  yellow: gen.oneOf(
    gen.constant(null),
    gen.record({
      statement: gen.constant("no_depicted_person_named" as const),
      assetVersions: gen.dictionary(gen.string({ maxLength: 4 }), gen.string({ maxLength: 4 })),
    }),
  ),
  manualFinish: gen.bool(),
  rightsAcknowledged: gen.bool(),
  createdAt: gen.string({ maxLength: 10 }),
});

/** One mutation per signed field; every mutation must change the canonical bytes. */
const FIELD_MUTATORS: ReadonlyArray<readonly [string, (p: ApprovalInput) => ApprovalInput]> = [
  ["draftId", (p) => ({ ...p, draftId: `${p.draftId}x` })],
  ["revision", (p) => ({ ...p, revision: p.revision + 1 })],
  ["accountId", (p) => ({ ...p, accountId: `${p.accountId}x` })],
  ["mediaHashes", (p) => ({ ...p, mediaHashes: [...p.mediaHashes, "z"] })],
  ["caption", (p) => ({ ...p, caption: `${p.caption}x` })],
  ["altTexts", (p) => ({ ...p, altTexts: [...p.altTexts, "z"] })],
  ["people", (p) => ({ ...p, people: [...p.people, { handle: "h", role: "r", assetId: null, x: null, y: null }] })],
  ["format", (p) => ({ ...p, format: `${p.format}x` })],
  ["scheduleLocal", (p) => ({ ...p, scheduleLocal: p.scheduleLocal === null ? "x" : null })],
  ["scheduleUtc", (p) => ({ ...p, scheduleUtc: p.scheduleUtc === null ? "x" : null })],
  ["policyState", (p) => ({ ...p, policyState: `${p.policyState}x` })],
  ["yellow", (p) => ({
    ...p,
    yellow: p.yellow === null ? { statement: "no_depicted_person_named" as const, assetVersions: { a: "1" } } : null,
  })],
  ["manualFinish", (p) => ({ ...p, manualFinish: !p.manualFinish })],
  ["rightsAcknowledged", (p) => ({ ...p, rightsAcknowledged: !p.rightsAcknowledged })],
  ["createdAt", (p) => ({ ...p, createdAt: `${p.createdAt}x` })],
];

propTest("canonicalPayload binds every approval field and is deterministic", () => {
  return property(approvalGen, (payload) => {
    const input = payload as ApprovalInput;
    const canonical = JSON.stringify(canonicalPayload(input));
    assert.equal(JSON.stringify(canonicalPayload(structuredClone(input))), canonical, "canonical bytes must be deterministic");

    const seen = new Map<string, string>();
    for (const [field, mutate] of FIELD_MUTATORS) {
      const bytes = JSON.stringify(canonicalPayload(mutate(structuredClone(input))));
      assert.notEqual(bytes, canonical, `field ${field} is not bound by the canonical payload`);
      const collision = seen.get(bytes);
      assert.equal(collision, undefined, `fields ${collision} and ${field} collide in the canonical payload`);
      seen.set(bytes, field);
    }
  });
});
