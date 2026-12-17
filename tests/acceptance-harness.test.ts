/** Self-tests for the acceptance harnesses: they must work without real I/O. */

import { strict as assert } from "node:assert";
import { request } from "node:http";
import { test } from "node:test";
import { AppError, ERROR_CODES } from "../src/core/errors.ts";
import { activeImageSessionCount, startImageJobSession } from "../src/transport/image-session.ts";
import {
  createMetaGraphMock,
  httpGraphError,
  quotaPage,
  rateLimitError,
  tokenAuthError,
} from "./harness/meta-graph-mock.ts";
import { startOAuthMock } from "./harness/oauth-mock.ts";
import { createTunnelMock, ImageFetchClient } from "./harness/tunnel-mock.ts";
import { jpegFixture } from "./helpers/jpeg.ts";

function rawStatus(url: string, host: string): Promise<number> {
  const target = new URL(url);
  return new Promise((resolveStatus, rejectStatus) => {
    const req = request({ host: target.hostname, port: target.port, path: "/", headers: { host } }, (res) => {
      res.resume();
      res.once("end", () => resolveStatus(res.statusCode ?? 0));
    });
    req.once("error", rejectStatus);
    req.end();
  });
}

test("harness meta graph mock: paging, children, statuses, quota shapes, details and call log", async () => {
  const mock = createMetaGraphMock({
    pages: {
      "/ig/media": [
        { data: [{ id: "m1" }], paging: { cursors: { after: "c1" }, next: "https://mock/next" } },
        { data: [{ id: "m2" }] },
      ],
    },
    children: { m1: ["c1", "c2", "c3", "c4", "c5"] },
    details: { "/media_1": { permalink: "perm-1" } },
    quota: quotaPage(10, 4, "top"),
    statusCodes: ["IN_PROGRESS", "FINISHED"],
  });

  const first = await mock.get("/ig/media", { fields: "id" });
  assert.deepEqual(first.data, [{ id: "m1" }]);
  assert.equal(first.paging?.cursors?.after, "c1");
  assert.equal(first.paging?.next, "https://mock/next");
  const second = await mock.get("/ig/media", { fields: "id", after: "c1" });
  assert.deepEqual(second.data, [{ id: "m2" }]);

  const childPage1 = await mock.get("/m1/children");
  assert.equal(childPage1.data.length, 4);
  const childPage2 = await mock.get("/m1/children", { after: "child-4" });
  assert.deepEqual(childPage2.data, [{ id: "c5" }]);

  assert.deepEqual(await mock.get("/cont_1", { fields: "status_code" }), { data: [{ status_code: "IN_PROGRESS" }] });
  assert.deepEqual(await mock.get("/cont_1", { fields: "status_code" }), { data: [{ status_code: "FINISHED" }] });
  const quota = (await mock.get("/ig/content_publishing_limit")) as unknown as Record<string, unknown>;
  assert.deepEqual({ total: quota["quota_total"], usage: quota["quota_usage"] }, { total: 10, usage: 4 });
  const dataQuota = createMetaGraphMock({ quota: quotaPage(50, 1) });
  assert.deepEqual((await dataQuota.get("/ig/content_publishing_limit")).data, [{ quota_total: 50, quota_usage: 1 }]);
  assert.deepEqual(await mock.get("/media_1"), { data: [{ permalink: "perm-1" }] });
  assert.equal(mock.calls.length, 8);
  assert.equal(mock.callsFor("get").length, 8);
  assert.equal(mock.calls[0]?.params["fields"], "id");
});

test("harness meta graph mock: per-path, rate-limit, token, warning and config_issue injection", async () => {
  const mock = createMetaGraphMock({
    failGet: { "/ig/blocked": httpGraphError(403, "permission denied") },
    statusTopLevel: true,
    statusCodes: ["EXPIRED"],
  });
  mock.rateLimit("/ig/rate");
  mock.failToken("refresh", tokenAuthError());
  mock.failToken("revoke", tokenAuthError());
  mock.setPublishWarnings(["user_tags failed"]);

  await assert.rejects(mock.get("/ig/blocked"), (error: unknown) =>
    error instanceof AppError && error.code === ERROR_CODES.unavailable && /HTTP 403/.test(error.message));
  await assert.rejects(mock.get("/ig/rate"), (error: unknown) =>
    error instanceof AppError && /429/.test(error.message));
  await assert.rejects(mock.post("/refresh_access_token", {}), (error: unknown) =>
    error instanceof AppError && error.code === ERROR_CODES.unauthorized);
  await assert.rejects(mock.post("/oauth/revoke", {}), (error: unknown) =>
    error instanceof AppError && error.code === ERROR_CODES.unauthorized);
  assert.deepEqual(await mock.get("/cont_1", { fields: "status_code" }), { status_code: "EXPIRED" });

  const published = await mock.post("/ig/media_publish", { creation_id: "cont_1" });
  assert.deepEqual(published["warnings"], ["user_tags failed"]);
  assert.equal(mock.publishPosts().length, 1);
  mock.setPublishResponse({ config_issue: "caption trimmed" }, "data");
  const warned = await mock.post("/ig/media_publish", { creation_id: "cont_2" });
  assert.deepEqual(warned["data"], [{ config_issue: "caption trimmed" }]);
  assert.ok(mock.publishPosts()[1]?.form["creation_id"] === "cont_2");
  assert.equal(rateLimitError().message.includes("429"), true);

  // All five documented container status codes can be scripted in order.
  const statuses = createMetaGraphMock({
    statusCodes: ["IN_PROGRESS", "FINISHED", "ERROR", "EXPIRED", "PUBLISHED"],
  });
  const seen: string[] = [];
  for (let index = 0; index < 5; index++) {
    const status = await statuses.get(`/cont_${index}`, { fields: "status_code" });
    seen.push(String(status["data"]?.[0]?.["status_code"]));
  }
  assert.deepEqual(seen, ["IN_PROGRESS", "FINISHED", "ERROR", "EXPIRED", "PUBLISHED"]);
});

test("harness oauth mock: state echo, exchange/refresh/revocation and state mismatch rejection", async () => {
  const oauth = await startOAuthMock();
  try {
    const location = await oauth.authorize("state-abc");
    assert.match(location, /state=state-abc/u);
    oauth.assertStateEcho("state-abc");
    oauth.assertLocationState(location, "state-abc");
    assert.throws(() => oauth.assertStateEcho("state-wrong"), /state mismatch/u);
    assert.throws(() => oauth.assertLocationState(location, "state-wrong"), /state mismatch/u);

    const exchange = await oauth.fetchToken({ grant_type: "authorization_code", code: "igp-code-synthetic" });
    assert.equal(exchange.status, 200);
    assert.equal(exchange.body["access_token"], "short-token-synthetic");
    const refresh = await oauth.fetchToken({ grant_type: "refresh_token", refresh_token: "short-refresh-synthetic" });
    assert.equal(refresh.body["access_token"], "long-token-synthetic");
    const revoked = await oauth.fetchToken({ op: "revoke" });
    assert.deepEqual(revoked.body, {});
    assert.ok(oauth.requests.some((entry) => entry.path === "/token"));
  } finally {
    await oauth.close();
  }
});

test("harness oauth mock: injected 401 errors and loopback-only redirects/hosts", async () => {
  const oauth = await startOAuthMock();
  try {
    oauth.setError("refresh", tokenAuthError());
    const failed = await oauth.fetchToken({ grant_type: "refresh_token" });
    assert.equal(failed.status, 401);
    const external = await fetch(`${oauth.url}/authorize?state=s1&redirect_uri=https%3A%2F%2Fevil.example%2Fcb`, {
      redirect: "manual",
    });
    assert.equal(external.status, 400);
    assert.equal(await rawStatus(oauth.url, "evil.example"), 421);
  } finally {
    await oauth.close();
  }
});

test("harness tunnel mock: connect/close/dispose tracking, disconnect/reconnect and abort", async () => {
  const sdk = createTunnelMock();
  const before = activeImageSessionCount();
  const session = await startImageJobSession({
    images: [jpegFixture()],
    provider: sdk.provider(),
    inProcess: true,
  });
  try {
    assert.equal(sdk.connectCalls.length, 1);
    assert.equal(sdk.connectCalls[0]?.routeName, session.routeName);
    const opaque = /\/m\/([0-9a-f]{64})\.jpg/u.exec(session.publicUrls[0] as string)?.[1] ?? "";
    const client = new ImageFetchClient(new URL(session.publicUrls[0] as string).origin);
    assert.equal((await client.fetchImage(opaque)).status, 200);
    assert.equal((await client.headImage(opaque)).status, 200);

    sdk.simulateDisconnect();
    assert.equal(sdk.isConnected, false);
    sdk.simulateReconnect();
    assert.equal(sdk.isConnected, true);
  } finally {
    await session.stop();
  }
  assert.deepEqual(sdk.closeCalls, [session.routeName]);
  assert.ok(sdk.events.includes("abort"));
  await sdk.dispose();
  assert.equal(sdk.disposeCalls, 1);
  assert.equal(activeImageSessionCount(), before);
});

test("harness tunnel mock: a connect failure leaves no session and records the abort", async () => {
  const before = activeImageSessionCount();
  const sdk = createTunnelMock({ failConnect: new AppError(ERROR_CODES.unavailable, "no route") });
  await assert.rejects(
    startImageJobSession({ images: [jpegFixture()], provider: sdk.provider(), inProcess: true }),
    /no route/,
  );
  assert.equal(activeImageSessionCount(), before);
  assert.equal(sdk.connectCalls.length, 1);
  assert.ok(sdk.events.includes("abort"));
});
