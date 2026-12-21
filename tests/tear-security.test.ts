/**
 * tear property tests for security-critical pure functions.
 *
 * The invariant checked here is the capability-id boundary of the per-job
 * image server: an id is the only thing a tunnel request can name, so an
 * accepted id must never contain a path separator, a dot, an uppercase
 * variant or any other byte outside lowercase hex.
 */
import assert from "node:assert/strict";
import { after } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { propTest } from "@anomaly/tear/pbt/node";
import { gen, property } from "@anomaly/tear/pbt";
import { canonicalPayload, createApproval, verifyApproval, type ApprovalPayload } from "../src/approval/approve.ts";
import { signerMatches } from "../src/approval/signer.ts";
import type { GraphClient, GraphPage } from "../src/archive/meta-graph.ts";
import { resolveConfig } from "../src/core/config.ts";
import { AppError } from "../src/core/errors.ts";
import { runPublishTarget } from "../src/publish/target-pipeline.ts";
import { isValidImageId } from "../src/transport/image-server.ts";
import { isValidRouteName, newRouteName, OAUTH_ROUTE, SimulatedTunnelProvider } from "../src/transport/tunnel.ts";
import { openDatabase } from "../src/store/db.ts";
import {
  PUBLISH_TARGET_TERMINAL_STATES, Repository,
} from "../src/store/repository.ts";
import { grantRights } from "./harness/fixtures.ts";
import { currentEligibilityVersion } from "../src/policy/classification.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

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
    assert.equal(isValidRouteName(OAUTH_ROUTE), true, "the fixed OAuth route must stay accepted");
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

    // The legacy shape is the modern one minus exactly the rights acknowledgement.
    const modern = canonicalPayload(input) as ApprovalPayload;
    const legacyExpected: Record<string, unknown> = { ...modern };
    delete legacyExpected["rightsAcknowledged"];
    const legacy = canonicalPayload(input, { includeRightsAck: false });
    assert.deepEqual(legacy, legacyExpected);
    // Already-signed legacy approvals depend on this exact historical order.
    assert.deepEqual(Object.keys(legacy), [
      "v", "draftId", "revision", "accountId", "mediaHashes", "caption", "altTexts", "people",
      "format", "scheduleLocal", "scheduleUtc", "policyState", "yellow", "manualFinish", "createdAt",
    ]);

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

// --- Publish-target lifecycle -------------------------------------------------

const TARGET_ACTIONS = [
  "acquire-a", "acquire-b", "renew-a", "release-a", "stop", "approve", "publish", "reconcile",
] as const;

propTest("target lifecycle keeps its safety invariants under arbitrary action sequences", () => {
  return property(gen.array(gen.constantFrom(...TARGET_ACTIONS), { maxLength: 15 }), (actions) => {
    const db = openDatabase(":memory:");
    try {
      const repo = new Repository(db);
      const draft = repo.createDraft({ format: "feed", sourceKind: "folder" });
      repo.db.prepare("UPDATE drafts SET approved_revision = 1 WHERE id = ?").run(draft.id);
      const target = repo.createPublishTarget({
        draftId: draft.id, platform: "instagram", accountId: "acc", targetExternalId: "ig-1",
        approvedRevision: 1, state: "approved",
      });
      let terminal: string | null = null;
      for (const action of actions) {
        if (terminal !== null) {
          assert.equal(repo.getPublishTarget(target.id).state, terminal, "a terminal target must never change");
        }
        const before = repo.getPublishTarget(target.id);
        try {
          switch (action) {
            case "acquire-a": repo.acquirePublishTargetLease(target.id, "worker-a", 60_000); break;
            case "acquire-b": repo.acquirePublishTargetLease(target.id, "worker-b", 60_000); break;
            case "renew-a": repo.renewPublishTargetLease(target.id, "worker-a", 60_000); break;
            case "release-a": repo.releasePublishTargetLease(target.id, "worker-a"); break;
            case "stop": repo.stopPublishTarget(target.id); break;
            case "approve": repo.setPublishTargetState(target.id, "approved"); break;
            case "publish":
              repo.setPublishTargetState(target.id, "published", { publishedAt: "2026-01-01T00:00:00.000Z" });
              break;
            case "reconcile": repo.setPublishTargetState(target.id, "needs_reconcile"); break;
          }
        } catch {
          // Rejected transitions are part of the state machine.
        }
        const after = repo.getPublishTarget(target.id);
        assert.equal(after.needsReconcile, after.state === "needs_reconcile", "the mirror must equal the state");
        assert.equal(after.publishedAt !== null && after.state !== "published", false, "marker only on published");
        if (after.leaseOwner !== null) assert.ok(["worker-a", "worker-b"].includes(after.leaseOwner), "one lease owner");
        if (action === "stop" && before.state === "needs_reconcile") {
          assert.equal(after.state, "needs_reconcile", "stop must never hide a possible post behind a terminal cancel");
        }
        if (after.state === "published") {
          assert.equal(repo.acquirePublishTargetLease(target.id, "worker-a", 60_000), false, "published is never leasable");
        }
        if (terminal === null && (PUBLISH_TARGET_TERMINAL_STATES as readonly string[]).includes(after.state)) {
          terminal = after.state;
        }
      }
    } finally {
      db.close();
    }
  });
});

// --- Publish-target pipeline boundary ------------------------------------------

/** Minimal Graph stand-in: one container, one publish, optional publish failure. */
class TearGraph implements GraphClient {
  calls = 0;
  publishPosts = 0;
  failPublish = false;

  async get(_path: string, params: Record<string, string> = {}): Promise<GraphPage> {
    this.calls += 1;
    if ((params["fields"] ?? "").includes("status_code")) return { data: [{ status_code: "FINISHED" }] };
    return { data: [{}] };
  }

  async getNode(path: string): Promise<Record<string, unknown>> {
    throw new Error(`unexpected node read: ${path}`);
  }

  async post(path: string, _form: Record<string, string>): Promise<Record<string, unknown>> {
    this.calls += 1;
    if (path.endsWith("/media")) return { id: `cont_${this.calls}` };
    if (path.endsWith("/media_publish")) {
      this.publishPosts += 1;
      if (this.failPublish) throw new Error("network down");
      return { id: "media_1" };
    }
    throw new Error(`unexpected post path ${path}`);
  }
}

interface TargetFixture {
  repo: Repository;
  config: ReturnType<typeof resolveConfig>;
  draftId: string;
  approvalId: string;
  mediaHashes: string[];
  close: () => void;
}

function targetFixture(): TargetFixture {
  const dir = mkdtempSync(join(tmpdir(), "igplan-tear-target-"));
  const config = resolveConfig({ dataDir: join(dir, "data"), create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  repo.db
    .prepare("INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext','tester','x','x')")
    .run();
  const draft = repo.createDraft({ format: "feed", sourceKind: "folder", caption: "Abend.", accountId: "acc" });
  const assetId = repo.registerAsset({
    classification: "green", classificationVersion: currentEligibilityVersion(repo), originalName: "x.jpg", contentHash: "h0",
  });
  repo.addDraftImage(draft.id, assetId, { altText: "Alt" });
  mkdirSync(join(config.mediaDir, assetId), { recursive: true });
  writeFileSync(join(config.mediaDir, assetId, "derivative.jpg"), jpegFixture({ width: 1080, height: 1350 }));
  grantRights(repo, [assetId]);
  const created = createApproval(repo, config, draft.id, {
    accountId: "acc", now: () => new Date("2026-01-10T10:00:00Z"),
  });
  return {
    repo, config, draftId: draft.id, approvalId: created.approvalId,
    mediaHashes: created.payload.mediaHashes,
    close: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const APPROVAL_SCENARIOS = ["valid", "missing", "broken", "stale"] as const;
const LEASE_SCENARIOS = ["none", "foreign", "own"] as const;

let targetCounter = 0;

propTest("a target only publishes through its own lease and a verified approval", () => {
  const f = targetFixture();
  after(() => f.close()); // one shared fixture for all generated cases
  const deps = {
    repo: f.repo,
    config: f.config,
    graphFor: () => new TearGraph(),
    tunnelProvider: new SimulatedTunnelProvider(),
    // Fast tests opt in explicitly; production (no sessionOptions) uses the child.
    sessionOptions: { inProcess: true },
    now: () => new Date("2026-01-10T12:00:00Z"),
    sleep: async () => {},
    pollIntervalMs: 1,
    maxPollMs: 1000,
    leaseOwner: "worker",
  };
  return property(
    gen.record({
      approval: gen.constantFrom(...APPROVAL_SCENARIOS),
      lease: gen.constantFrom(...LEASE_SCENARIOS),
      graphFails: gen.bool(),
    }),
    async ({ approval, lease, graphFails }) => {
      targetCounter += 1;
      const graph = new TearGraph();
      graph.failPublish = graphFails;
      const target = f.repo.createPublishTarget({
        draftId: f.draftId, platform: "instagram", accountId: "acc",
        targetExternalId: String(1000 + targetCounter), approvedRevision: 1,
        approvalId: f.approvalId, state: "approved", mediaHashes: f.mediaHashes,
      });
      if (lease !== "none") f.repo.acquirePublishTargetLease(target.id, lease === "own" ? "worker" : "other", 60_000);
      if (approval === "missing") {
        f.repo.db.prepare("UPDATE publish_targets SET approval_id = NULL WHERE id = ?").run(target.id);
      } else if (approval === "broken") {
        const row = f.repo.db.prepare("SELECT * FROM approvals WHERE id = ?").get(f.approvalId) as Record<string, unknown>;
        const copy = { ...row, id: `broken-${targetCounter}`, signature: "AAAA" };
        const columns = Object.keys(copy);
        f.repo.db.prepare(`INSERT INTO approvals (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
          .run(...Object.values(copy));
        f.repo.db.prepare("UPDATE publish_targets SET approval_id = ? WHERE id = ?").run(copy["id"], target.id);
      } else if (approval === "stale") {
        f.repo.db.prepare("UPDATE publish_targets SET approved_revision = 2 WHERE id = ?").run(target.id);
      }

      let conflict = false;
      try {
        await runPublishTarget(target.id, { ...deps, graphFor: () => graph });
      } catch (error) {
        conflict = error instanceof AppError && error.code === "conflict";
        if (!conflict) throw error;
      } finally {
        // no-op when the pipeline already released
      }
      const after = f.repo.getPublishTarget(target.id);

      assert.ok(graph.publishPosts <= 1, `at most one publish POST, saw ${graph.publishPosts}`);
      if (after.state === "published") {
        assert.equal(graph.publishPosts, 1, "published implies exactly one publish POST");
        assert.ok(after.postId !== null, "published implies a recorded post id");
        assert.ok(after.publishedAt !== null, "published implies a publication time");
        assert.equal(after.leaseOwner, null, "a published target holds no lease");
      }
      if (lease === "foreign") {
        assert.equal(graph.calls, 0, "a foreign lease blocks every graph call");
        assert.equal(after.state, "approved", "a foreign lease leaves the target untouched");
        assert.equal(after.leaseOwner, "other");
      }
      if (approval !== "valid") {
        assert.equal(graph.publishPosts, 0, `a ${approval} approval must never publish`);
        assert.ok(after.state === "failed" || after.state === "approved" || conflict);
      }
      if (graphFails && graph.publishPosts === 1) {
        assert.equal(after.state, "needs_reconcile", "an ambiguous publish is parked as uncertain");
        assert.equal(after.postId, null, "an uncertain publish records no post id");
      }
      if (after.state === "needs_reconcile") {
        assert.equal(f.repo.acquirePublishTargetLease(after.id, "worker", 1000), false, "uncertain is never leasable");
      }
    },
  );
});

const KNOWN_SIGNER_KINDS = ["local-key", "keychain-secure-enclave", "keychain-prompt", "secret-service", "dpapi"];

propTest("signerMatches accepts only a known kind with the exact fingerprint", () => {
  return property(
    gen.record({ kind: adversarialString, storedFingerprint: adversarialString, fingerprint: adversarialString }),
    ({ kind, storedFingerprint, fingerprint }) => {
      const accepted = signerMatches(`${kind}:${storedFingerprint}`, fingerprint);
      if (!accepted) return;
      assert.ok(KNOWN_SIGNER_KINDS.includes(kind), `accepted unknown kind ${JSON.stringify(kind)}`);
      assert.equal(storedFingerprint, fingerprint);
    },
  );
});

propTest("a known signer kind matches exactly its own fingerprint and nothing longer", () => {
  return property(
    gen.record({ kind: gen.constantFrom(...KNOWN_SIGNER_KINDS), fingerprint: adversarialString }),
    ({ kind, fingerprint }) => {
      assert.equal(signerMatches(`${kind}:${fingerprint}`, fingerprint), true);
      assert.equal(signerMatches(`${kind}:${fingerprint}x`, fingerprint), false);
      assert.equal(signerMatches(`${kind}:x${fingerprint}`, fingerprint), false);
    },
  );
});

propTest("verifyApproval accepts only the signer label recorded beside the key", () => {
  const f = targetFixture();
  after(() => f.close());
  const recorded = f.repo.getApproval(f.approvalId).signer;
  return property(
    gen.record({ kind: adversarialString, fingerprint: adversarialString }),
    ({ kind, fingerprint }) => {
      const label = `${kind}:${fingerprint}`;
      f.repo.db.prepare("UPDATE approvals SET signer = ? WHERE id = ?").run(label, f.approvalId);
      const result = verifyApproval(f.repo, f.config, f.approvalId);
      assert.equal(result.ok, label === recorded, `label ${JSON.stringify(label)} must ${label === recorded ? "" : "not "}verify`);
    },
  );
});
