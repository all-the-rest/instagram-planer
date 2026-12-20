import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../src/core/config.ts";
import { startAppServer } from "../src/app/server.ts";
import type { AgentToken } from "../src/app/routes.ts";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { agentIdForToken, confirmDraftProposal, createDraftProposal, getDraftProposal, PROPOSAL_LIMITS } from "../src/proposals/proposals.ts";

const SESSION = "proposal-session-token";
const PROPOSE_TOKEN = "agent-propose-token";
const SECOND_PROPOSE_TOKEN = "agent-propose-token-2";
const READ_TOKEN = "agent-read-token";
const TOKENS: Map<string, AgentToken> = new Map([
  [PROPOSE_TOKEN, { capabilities: ["draft:propose", "draft:read"] }],
  [SECOND_PROPOSE_TOKEN, { capabilities: ["draft:propose"] }],
  [READ_TOKEN, { capabilities: ["draft:read"] }],
]);

async function withServer(run: (ctx: { url: string; repo: Repository }) => Promise<void>): Promise<void> {
  const dataDir = join(tmpdir(), `igplan-proposals-${process.pid}-${Math.random().toString(16).slice(2)}`);
  const config = resolveConfig({ dataDir, create: true });
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  const running = await startAppServer({ config, repo, sessionToken: SESSION, agentTokens: TOKENS });
  try {
    await run({ url: running.url, repo });
  } finally {
    await running.close();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function human(url: string): (path: string, options?: RequestInit) => Promise<Response> {
  return (path, options = {}) => fetch(`${url}${path}`, {
    ...options,
    headers: { "x-session-token": SESSION, "content-type": "application/json", ...(options.headers ?? {}) },
  });
}

function agent(url: string, token = PROPOSE_TOKEN): (path: string, options?: RequestInit) => Promise<Response> {
  return (path, options = {}) => fetch(`${url}${path}`, {
    ...options,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(options.headers ?? {}) },
  });
}

function seedAssets(repo: Repository, ids: string[] = ["as_p1", "as_p2"]): string[] {
  for (const id of ids) repo.registerAsset({ id, classification: "green", contentHash: `hash-${id}` });
  return ids;
}

function proposalBody(assetIds: string[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ format: "carousel", assetIds, caption: "Vorbereiteter Grundinhalt", ...extra });
}

test("an agent proposal is pending, not a draft, and cannot be approved or published", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const call = agent(url);
    const created = await call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds) });
    assert.equal(created.status, 201);
    const proposal = await created.json() as { id: string; status: string; assetIds: string[] };
    assert.equal(proposal.status, "open");
    assert.deepEqual(proposal.assetIds, assetIds);

    // Not a draft: nothing exists that an approval or a publish job could bind to.
    assert.equal(repo.listDrafts().length, 0);
    assert.equal(repo.findDraft(proposal.id), null);
    const jobs = repo.db.prepare("SELECT COUNT(*) AS n FROM publish_jobs").get();
    assert.equal(Number(jobs?.["n"]), 0);
    const approvals = repo.db.prepare("SELECT COUNT(*) AS n FROM approvals").get();
    assert.equal(Number(approvals?.["n"]), 0);

    const humanCall = human(url);
    const listed = await humanCall("/api/v1/draft-proposals?status=open");
    assert.equal(listed.status, 200);
    const list = await listed.json() as { proposals: { id: string }[] };
    assert.deepEqual(list.proposals.map((entry) => entry.id), [proposal.id]);

    // No approve/publish/schedule route exists for a proposal.
    for (const action of ["approve", "publish", "schedule"]) {
      const refused = await humanCall(`/api/v1/draft-proposals/${proposal.id}/${action}`, { method: "POST" });
      assert.equal(refused.status, 404, action);
      // The proposing agent is refused just as literally, not only the human.
      const agentRefused = await call(`/api/v1/draft-proposals/${proposal.id}/${action}`, { method: "POST" });
      assert.equal(agentRefused.status, 404, action);
    }
  });
});

test("capability matrix: draft:propose is required and never grants confirm or draft creation", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const readOnly = agent(url, READ_TOKEN);
    const withoutCapability = await readOnly("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds) });
    assert.equal(withoutCapability.status, 403);

    const propose = agent(url);
    const created = await propose("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds) });
    assert.equal(created.status, 201);
    const proposal = await created.json() as { id: string };

    // The same token cannot confirm its own proposal.
    const confirm = await propose(`/api/v1/draft-proposals/${proposal.id}/confirm`, { method: "POST" });
    assert.equal(confirm.status, 403);
    const reject = await propose(`/api/v1/draft-proposals/${proposal.id}/reject`, { method: "POST" });
    assert.equal(reject.status, 403);
    // Nor can it create a draft directly or edit one.
    const direct = await propose("/api/v1/drafts", { method: "POST", body: proposalBody(assetIds) });
    assert.equal(direct.status, 403);

    const anonymous = await fetch(`${url}/api/v1/draft-proposals`, {
      method: "POST", headers: { "content-type": "application/json" }, body: proposalBody(assetIds),
    });
    assert.equal(anonymous.status, 401);
    // A human session is the wrong actor here: a clear 403, never a 500.
    const humanCreate = await human(url)("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds) });
    assert.equal(humanCreate.status, 403);

    // The proposal is still open after the refused attempts.
    assert.equal(repo.db.prepare("SELECT status FROM draft_proposals WHERE id = ?").get(proposal.id)?.["status"], "open");
  });
});

test("idempotency key and volume limits bound the proposal inbox", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const call = agent(url);
    const first = await call("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { idempotencyKey: "retry-1" }),
    });
    const second = await call("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { idempotencyKey: "retry-1" }),
    });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal((await first.json() as { id: string }).id, (await second.json() as { id: string }).id);
    const count = repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get();
    assert.equal(Number(count?.["n"]), 1);

    // Rate limit: ten proposals per minute, so the 11th is refused. The
    // idempotent proposal above already used one slot.
    for (let index = 0; index < PROPOSAL_LIMITS.maxPerMinute - 1; index++) {
      const response = await call("/api/v1/draft-proposals", {
        method: "POST", body: proposalBody(assetIds, { idempotencyKey: `rate-${index}` }),
      });
      assert.equal(response.status, 201, `proposal ${index}`);
    }
    const limited = await call("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { idempotencyKey: "rate-over" }),
    });
    assert.equal(limited.status, 403);
    assert.match(((await limited.json()) as { error: { message: string } }).error.message, /rate limit/);

    // Open-proposal cap: fill the table for another agent and expect refusal.
    const timestamp = new Date().toISOString();
    const insert = repo.db.prepare(
      `INSERT INTO draft_proposals (id, agent_id, format, source_kind, caption, timezone, asset_ids_json, status, created_at, updated_at)
       VALUES (?, ?, 'feed', 'manual', '', 'Europe/Vienna', ?, 'open', ?, ?)`,
    );
    const otherAgent = agentIdForToken(PROPOSE_TOKEN);
    for (let index = 0; index < PROPOSAL_LIMITS.maxOpenPerAgent; index++) {
      insert.run(`pp_seed_${index}`, otherAgent, JSON.stringify(assetIds), timestamp, timestamp);
    }
    const overCap = await fetch(`${url}/api/v1/draft-proposals`, {
      method: "POST",
      headers: { authorization: `Bearer ${PROPOSE_TOKEN}`, "content-type": "application/json" },
      body: proposalBody(assetIds),
    });
    assert.equal(overCap.status, 403);
    assert.match(((await overCap.json()) as { error: { message: string } }).error.message, /too many open/);
  });
});

test("policy applies before a proposal exists and again at confirmation", async () => {
  await withServer(async ({ url, repo }) => {
    seedAssets(repo, ["as_green", "as_yellow", "as_red", "as_unknown"]);
    repo.registerAsset({ id: "as_yellow", classification: "yellow", contentHash: "hy" });
    repo.registerAsset({ id: "as_red", classification: "red", contentHash: "hr" });
    repo.registerAsset({ id: "as_unknown", classification: "unknown", contentHash: "hu" });
    const call = agent(url);
    const post = (assetIds: string[], caption = "Text") =>
      call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds, { caption }) });

    assert.equal((await post(["as_red"])).status, 403);
    assert.equal((await post(["as_unknown"])).status, 403);
    assert.equal((await post(["as_yellow"], "mit @handle")).status, 403);
    const yellow = await post(["as_yellow"], "ohne Namen");
    assert.equal(yellow.status, 201);

    // A later reclassification blocks the confirmation and keeps it open.
    const green = await post(["as_green"], "Grün");
    assert.equal(green.status, 201);
    const proposal = await green.json() as { id: string };
    repo.registerAsset({ id: "as_green", classification: "red", contentHash: "hash-as_green" });
    const refused = await human(url)(`/api/v1/draft-proposals/${proposal.id}/confirm`, { method: "POST" });
    assert.equal(refused.status, 403);
    const row = repo.db.prepare("SELECT status FROM draft_proposals WHERE id = ?").get(proposal.id);
    assert.equal(row?.["status"], "open");

    // Yellow at confirmation: the post-wide handle rule applies to the
    // proposal's own caption, so a reclassified asset blocks it too.
    seedAssets(repo, ["as_later_yellow", "as_later_unknown"]);
    const laterYellow = await post(["as_later_yellow"], "Mit @name");
    assert.equal(laterYellow.status, 201);
    const yellowProposal = await laterYellow.json() as { id: string };
    repo.registerAsset({ id: "as_later_yellow", classification: "yellow", contentHash: "hash-as_later_yellow" });
    const yellowRefused = await human(url)(`/api/v1/draft-proposals/${yellowProposal.id}/confirm`, { method: "POST" });
    assert.equal(yellowRefused.status, 403);

    // Unknown at confirmation is a hold, never a promotion.
    const laterUnknown = await post(["as_later_unknown"], "Ohne Namen");
    assert.equal(laterUnknown.status, 201);
    const unknownProposal = await laterUnknown.json() as { id: string };
    repo.registerAsset({ id: "as_later_unknown", classification: "unknown", contentHash: "hash-as_later_unknown" });
    const unknownRefused = await human(url)(`/api/v1/draft-proposals/${unknownProposal.id}/confirm`, { method: "POST" });
    assert.equal(unknownRefused.status, 403);
    assert.equal(repo.listDrafts().length, 0, "no policy-refused confirmation created a draft");
  });
});

test("the token is never stored or echoed and idempotency is per agent", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const first = await agent(url)("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { idempotencyKey: "shared-key" }),
    });
    assert.equal(first.status, 201);
    const firstBody = await first.json() as { id: string };
    assert.equal(JSON.stringify(firstBody).includes(PROPOSE_TOKEN), false, "the token is never echoed");
    const row = repo.db.prepare("SELECT agent_id FROM draft_proposals").get();
    assert.equal(String(row?.["agent_id"]).includes(PROPOSE_TOKEN), false, "only the hash is stored");

    // The same key from another token is a different proposal: uniqueness is
    // per agent, so one agent cannot replay or block another's key.
    const second = await agent(url, SECOND_PROPOSE_TOKEN)("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { idempotencyKey: "shared-key" }),
    });
    assert.equal(second.status, 201);
    assert.notEqual(firstBody.id, (await second.json() as { id: string }).id);
    assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 2);
  });
});

test("DST gap and fold are refused at proposal creation", async () => {
  const message = async (response: Response): Promise<string> =>
    ((await response.json()) as { error: { message: string } }).error.message;
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const call = agent(url);
    // Europe/Vienna 2027: clocks jump on 28 March 02:00 and fall back on 31 October 03:00.
    const gap = await call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds, { scheduleLocal: "2027-03-28T02:30" }) });
    assert.equal(gap.status, 400);
    assert.match(await message(gap), /DST gap|does not exist/u);
    const fold = await call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds, { scheduleLocal: "2027-10-31T02:30" }) });
    assert.equal(fold.status, 400);
    assert.match(await message(fold), /DST fold|ambiguous/u);
    assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 0);
  });
});

test("a malformed schedule is rejected with 400 and creates nothing", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const response = await agent(url)("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds, { scheduleLocal: "morgen" }),
    });
    assert.equal(response.status, 400, "a plain Error would surface as 500");
    assert.match(((await response.json()) as { error: { message: string } }).error.message, /scheduleLocal/);
    assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 0);
  });
});

test("an empty idempotency key is treated as no key", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const call = agent(url);
    const first = await call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds, { idempotencyKey: "" }) });
    const second = await call("/api/v1/draft-proposals", { method: "POST", body: proposalBody(assetIds, { idempotencyKey: "" }) });
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.notEqual((await first.json() as { id: string }).id, (await second.json() as { id: string }).id);
    assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM draft_proposals").get()?.["n"]), 2);
  });
});

test("a failed promotion rolls back the draft and the claim, then succeeds on retry", async () => {
  await withServer(async ({ repo }) => {
    const assetIds = seedAssets(repo);
    const proposal = createDraftProposal(repo, {
      agentId: "agent-x", format: "carousel", assetIds, caption: "Retry", scheduleLocal: "2027-01-15T09:30",
    });
    const patched = repo as unknown as Record<string, unknown>;
    patched["updateDraft"] = () => { throw new Error("injected write failure"); };
    try {
      assert.throws(() => confirmDraftProposal(repo, proposal.id), /injected write failure/u);
    } finally {
      delete patched["updateDraft"];
    }
    assert.equal(getDraftProposal(repo, proposal.id).status, "open", "no stuck confirming state");
    assert.equal(repo.listDrafts().length, 0, "the draft created inside the transaction is rolled back");

    const draft = confirmDraftProposal(repo, proposal.id);
    assert.ok(draft.scheduleUtc);
    assert.equal(getDraftProposal(repo, proposal.id).status, "confirmed");
    assert.equal(repo.listDrafts().length, 1, "the retry creates exactly one draft");
  });
});

test("human confirmation creates exactly one draft; rejection creates none", async () => {
  await withServer(async ({ url, repo }) => {
    const assetIds = seedAssets(repo);
    const call = agent(url);
    const created = await call("/api/v1/draft-proposals", {
      method: "POST",
      body: proposalBody(assetIds, { caption: "Abendlicht", scheduleLocal: "2027-01-15T09:30" }),
    });
    assert.equal(created.status, 201);
    const proposal = await created.json() as { id: string };

    const humanCall = human(url);
    const confirmed = await humanCall(`/api/v1/draft-proposals/${proposal.id}/confirm`, { method: "POST" });
    assert.equal(confirmed.status, 201);
    const draft = await confirmed.json() as { id: string; caption: string; images: { assetId: string }[]; scheduleUtc: string; revision: number };
    assert.equal(draft.caption, "Abendlicht");
    assert.deepEqual(draft.images.map((image) => image.assetId), assetIds);
    assert.ok(draft.scheduleUtc);
    assert.equal(repo.listDrafts().length, 1);
    // Confirmation only promotes a proposal: no approval, no publish job.
    assert.equal(repo.getDraft(draft.id).approvedRevision, null);
    assert.equal(Number(repo.db.prepare("SELECT COUNT(*) AS n FROM publish_jobs").get()?.["n"]), 0);

    // A second confirmation cannot produce a second draft.
    const again = await humanCall(`/api/v1/draft-proposals/${proposal.id}/confirm`, { method: "POST" });
    assert.equal(again.status, 409);
    assert.equal(repo.listDrafts().length, 1);

    const secondProposal = await (await call("/api/v1/draft-proposals", {
      method: "POST", body: proposalBody(assetIds),
    })).json() as { id: string };
    const rejected = await humanCall(`/api/v1/draft-proposals/${secondProposal.id}/reject`, { method: "POST" });
    assert.equal(rejected.status, 200);
    assert.equal((await rejected.json() as { status: string }).status, "rejected");
    assert.equal(repo.listDrafts().length, 1);
  });
});
