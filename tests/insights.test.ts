import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  bestHours, loadBestTimes, onlineFollowerHours, resetBestTimesCache, unavailableBestTimes,
} from "../src/app/insights.ts";
import { FakeMetaGraph } from "./harness/meta-graph-mock.ts";

test("online_followers hours are aggregated tolerantly and peaks capped at three", () => {
  const hours = onlineFollowerHours({
    data: [
      {
        name: "online_followers",
        period: "lifetime",
        values: [
          { value: { "18": 100, "19": 100, "7": 10, "25": 999, nope: 5 } },
          { value: { "18": 20 } },
        ],
      },
      { name: "other_metric", values: [{ value: { "12": 500 } }] },
    ],
  });
  assert.deepEqual(hours, [
    { hour: 7, weight: 10 },
    { hour: 18, weight: 120 },
    { hour: 19, weight: 100 },
  ]);
  assert.deepEqual(bestHours(hours), [18, 19]);
  assert.deepEqual(bestHours([]), []);
});

test("best times are honest without permission and failures are throttled briefly", async () => {
  resetBestTimesCache();
  try {
    const failing = new FakeMetaGraph();
    failing.failGet("/ig-1/insights", new Error("missing permission"));
    const clock = { at: new Date("2026-01-01T10:00:00.000Z") };
    const denied = await loadBestTimes({ graph: failing, igUserId: "ig-1", now: () => clock.at });
    assert.equal(denied.available, false);
    assert.equal(denied.reason, "graph_error");
    assert.deepEqual(denied.best, []);

    const calls = failing.calls.length;
    clock.at = new Date("2026-01-01T10:00:30.000Z");
    const throttled = await loadBestTimes({ graph: failing, igUserId: "ig-1", now: () => clock.at });
    assert.equal(throttled.reason, "graph_error");
    assert.equal(failing.calls.length, calls, "a failure is not retried within a minute");
    clock.at = new Date("2026-01-01T10:01:01.000Z");
    await loadBestTimes({ graph: failing, igUserId: "ig-1", now: () => clock.at });
    assert.ok(failing.calls.length > calls, "after a minute it retries");

    const working = new FakeMetaGraph();
    working.onGet("/ig-tz/insights", () => ({
      data: [{ name: "online_followers", values: [{ value: { "18": 10, "19": 4 } }] }],
    }));
    const ok = await loadBestTimes({ graph: working, igUserId: "ig-tz" });
    assert.equal(ok.available, true);
    assert.equal(ok.source, "online_followers");
    assert.deepEqual(ok.best, [18]);

    const cachedCalls = working.calls.length;
    const cached = await loadBestTimes({ graph: working, igUserId: "ig-tz" });
    assert.equal(cached.available, true);
    assert.equal(working.calls.length, cachedCalls, "a success is cached for an hour");
    assert.ok(cached.fetchedAt);
  } finally {
    resetBestTimesCache();
  }
});

test("end_time hours are read in the account timezone when one is given", () => {
  const page = {
    data: [{
      name: "online_followers",
      values: [{ value: 5, end_time: "2026-01-10T17:30:00.000Z" }],
    }],
  };
  assert.deepEqual(onlineFollowerHours(page, "Europe/Vienna"), [{ hour: 18, weight: 5 }]);
  assert.deepEqual(onlineFollowerHours(page, "UTC"), [{ hour: 17, weight: 5 }]);
});

test("an empty insights answer falls back instead of inventing hours", async () => {
  resetBestTimesCache();
  try {
    const graph = new FakeMetaGraph();
    const empty = await loadBestTimes({ graph, igUserId: "ig-2" });
    assert.equal(empty.available, false);
    assert.equal(empty.reason, "no_data");

    const notConfigured = unavailableBestTimes("not_configured");
    assert.deepEqual(notConfigured, {
      available: false, reason: "not_configured", source: null, hours: [], best: [], fetchedAt: null,
    });
  } finally {
    resetBestTimesCache();
  }
});
