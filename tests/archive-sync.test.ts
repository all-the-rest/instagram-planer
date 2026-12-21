import { strict as assert } from "node:assert";
import { test } from "node:test";
import { openDatabase } from "../src/store/db.ts";
import { Repository } from "../src/store/repository.ts";
import { syncInstagram } from "../src/archive/sync.ts";
import { HttpGraphClient, type GraphClient, type GraphPage } from "../src/archive/meta-graph.ts";
import { AppError } from "../src/core/errors.ts";

function freshRepo(): { repo: Repository; close: () => void } {
  const db = openDatabase(":memory:");
  const repo = new Repository(db);
  db.prepare(
    "INSERT INTO accounts (id, login_method, external_account_id, username, created_at, updated_at) VALUES ('acc','instagram_login','ext-acc','tester','x','x')",
  ).run();
  return { repo, close: () => db.close() };
}

const page = (data: Record<string, unknown>[], after?: string): GraphPage => ({
  data,
  ...(after ? { paging: { cursors: { after } } } : {}),
});

const mediaPage1 = page(
  [
    { id: "m1", media_type: "IMAGE", timestamp: "2026-01-10T00:00:00Z", caption: "A", permalink: "https://insta/p1" },
    { id: "m2", media_type: "CAROUSEL_ALBUM", timestamp: "2026-01-09T00:00:00Z" },
  ],
  "c1",
);
const mediaPage2 = page([{ id: "m3", media_type: "VIDEO", timestamp: "2026-01-08T00:00:00Z" }]);
const children = page([
  { id: "m2c1", media_type: "IMAGE", timestamp: "2026-01-09T00:00:00Z" },
  { id: "m2c2", media_type: "IMAGE", timestamp: "2026-01-09T00:00:00Z" },
]);
const collaborations = page([{ id: "col1", media_type: "IMAGE", timestamp: "2026-01-05T00:00:00Z" }]);
const stories = page([{ id: "st1", media_type: "IMAGE", timestamp: "2026-01-11T00:00:00Z", permalink: "https://insta/s1" }]);

interface FakeOptions {
  failSecondMediaPage?: boolean;
  failCollaborations?: boolean;
  incompleteChildren?: boolean;
  captionForM1?: string;
}

function fakeGraph(options: FakeOptions = {}): GraphClient {
  return {
    async get(path, params = {}) {
      if (path === "/ig-1/media") {
        if (params["after"] === "c1") {
          if (options.failSecondMediaPage) throw new Error("temporary network error");
          return mediaPage2;
        }
        return {
          ...mediaPage1,
          data: mediaPage1.data.map((item) =>
            item["id"] === "m1" ? { ...item, caption: options.captionForM1 ?? item["caption"] } : item,
          ),
        };
      }
      if (path === "/m2/children") {
        return options.incompleteChildren
          ? { ...children, paging: { cursors: { after: "always" } } }
          : children;
      }
      if (path === "/ig-1/collaborative_media") {
        if (options.failCollaborations) throw new Error("permission denied");
        return collaborations;
      }
      if (path === "/ig-1/stories") return stories;
      throw new Error(`unexpected path ${path}`);
    },
    async getNode(path) {
      throw new Error(`unexpected node read ${path}`);
    },
    async post() {
      // Read-only archive sync never posts; publishing has its own fake graph.
      throw new Error("unexpected post");
    },
  };
}

const ids = (repo: Repository): string[] =>
  repo.listMedia().map((row) => String(row["id"])).sort();

test("full sync imports own media, carousel children, collaborations and stories", async () => {
  const { repo } = freshRepo();
  const summary = await syncInstagram({
    repo, graph: fakeGraph(), accountId: "acc", igUserId: "ig-1", mode: "full",
    now: () => new Date("2026-01-12T00:00:00Z"),
  });
  assert.equal(summary.pages, 2);
  assert.equal(summary.carouselChildren, 2);
  assert.equal(summary.collaborations, 1);
  assert.equal(summary.stories, 1);
  assert.equal(repo.countMedia(), 7);
  assert.ok(summary.warnings.some((w) => w.includes("stories")));
  const state = repo.getSyncState("instagram");
  assert.equal(state?.["status"], "idle");
  assert.ok(state?.["last_success_at"]);
  const child = repo.getMedia("m2c1");
  assert.equal(child?.["parent_id"], "m2");
  assert.equal(child?.["origin"], "own");
  assert.equal(repo.getMedia("col1")?.["origin"], "collaboration");
});

test("aborted paging resumes from the checkpoint with the same stock and no duplicates", async () => {
  const { repo: fullRepo } = freshRepo();
  await syncInstagram({ repo: fullRepo, graph: fakeGraph(), accountId: "acc", igUserId: "ig-1", mode: "full" });
  const expected = ids(fullRepo);

  const { repo } = freshRepo();
  const failing = fakeGraph({ failSecondMediaPage: true });
  await assert.rejects(
    syncInstagram({ repo, graph: failing, accountId: "acc", igUserId: "ig-1", mode: "full" }),
    /temporary network error/,
  );
  const checkpoint = repo.getSyncState("instagram");
  assert.equal(checkpoint?.["status"], "running");
  assert.match(String(checkpoint?.["cursor_json"]), /c1/);

  const summary = await syncInstagram({ repo, graph: fakeGraph(), accountId: "acc", igUserId: "ig-1", mode: "incremental" });
  assert.equal(summary.resumedFromCursor, true);
  assert.deepEqual(ids(repo), expected);
  assert.equal(repo.countMedia(), expected.length);
});

test("follow-up sync is idempotent and updates edited metadata", async () => {
  const { repo } = freshRepo();
  await syncInstagram({ repo, graph: fakeGraph(), accountId: "acc", igUserId: "ig-1", mode: "full" });
  const count = repo.countMedia();
  await syncInstagram({ repo, graph: fakeGraph({ captionForM1: "A updated" }), accountId: "acc", igUserId: "ig-1", mode: "incremental" });
  assert.equal(repo.countMedia(), count);
  assert.equal(repo.getMedia("m1")?.["caption"], "A updated");
});

test("incomplete carousel child list is reported as a warning", async () => {
  const { repo } = freshRepo();
  const summary = await syncInstagram({
    repo, graph: fakeGraph({ incompleteChildren: true }), accountId: "acc", igUserId: "ig-1", mode: "full",
  });
  assert.ok(summary.warnings.some((w) => w.includes("carousel children incomplete")));
});

test("collaboration failure keeps the rest of the import", async () => {
  const { repo } = freshRepo();
  const summary = await syncInstagram({
    repo, graph: fakeGraph({ failCollaborations: true }), accountId: "acc", igUserId: "ig-1", mode: "full",
  });
  assert.ok(summary.warnings.some((w) => w.includes("collaborations unavailable")));
  assert.ok(repo.getMedia("m1"));
  assert.equal(repo.getMedia("col1"), null);
});

test("http graph client sends the token as header, never in the URL, and never logs it", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  const client = new HttpGraphClient("https://graph.example/v1/", "secret-token", okFetch);
  await client.get("/123/media", { fields: "id" });

  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url.includes("secret-token"), false);
  assert.equal(call.url.includes("access_token"), false);
  assert.equal((call.init?.headers as Record<string, string>)["authorization"], "Bearer secret-token");
  assert.equal(call.init?.redirect, "error");

  const failingFetch = (async () => new Response(null, { status: 401 })) as typeof fetch;
  const failing = new HttpGraphClient("https://graph.example/v1/", "secret-token", failingFetch);
  await assert.rejects(failing.get("/123/media"), (error: Error) => {
    assert.equal(error.message.includes("secret-token"), false);
    assert.equal(error.message.includes("graph.example"), false);
    return true;
  });
});

test("http graph client reads a node as a flat object, never through the list envelope", async () => {
  const flat = { id: "123", media_url: "https://cdn.example/x.jpg" };
  const fetchFn = (async () => new Response(JSON.stringify(flat), { status: 200 })) as typeof fetch;
  const client = new HttpGraphClient("https://graph.example/v1/", "secret-token", fetchFn);
  assert.deepEqual(await client.getNode("/123", { fields: "media_url" }), flat);
  // The list read keeps its strict `{ data: [...] }` contract.
  await assert.rejects(client.get("/123"), /without data array/u);
});

test("http graph client posts form fields with the token in the header only", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const okFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify({ id: "cont_1" }), { status: 200 });
  }) as typeof fetch;
  const client = new HttpGraphClient("https://graph.example/v1/", "secret-token", okFetch);
  const result = await client.post("/123/media", {
    image_url: "http://img.example/secret-path.jpg",
    caption: "abc",
  });
  assert.deepEqual(result, { id: "cont_1" });

  const call = calls[0];
  assert.ok(call);
  assert.equal(call.url.includes("secret-token"), false);
  assert.equal(call.url.includes("image_url"), false);
  assert.equal(call.url.includes("secret-path"), false);
  assert.equal(call.init?.method, "POST");
  assert.equal(call.init?.redirect, "error");
  const headers = call.init?.headers as Record<string, string>;
  assert.equal(headers["authorization"], "Bearer secret-token");
  assert.equal(headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(String(call.init?.body), "image_url=http%3A%2F%2Fimg.example%2Fsecret-path.jpg&caption=abc");

  const arrayFetch = (async () => new Response(JSON.stringify([1, 2]), { status: 200 })) as typeof fetch;
  await assert.rejects(
    new HttpGraphClient("https://graph.example/v1/", "secret-token", arrayFetch).post("/123/media", {}),
    (error: Error) => {
      assert.equal(error.message.includes("secret-token"), false);
      assert.equal(error.message.includes("graph.example"), false);
      return true;
    },
  );

  const failingFetch = (async () => new Response(null, { status: 401 })) as typeof fetch;
  await assert.rejects(
    new HttpGraphClient("https://graph.example/v1/", "secret-token", failingFetch).post("/123/media", {}),
    (error: Error) => {
      assert.equal(error.message.includes("secret-token"), false);
      assert.equal(error.message.includes("graph.example"), false);
      return true;
    },
  );
});

test("the graph client never sends its token to another host", async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;
  const client = new HttpGraphClient("https://graph.example/v1/", "secret-token", fetchFn);
  for (const path of ["//evil.example/x", "/http://evil.example/x", "/\\\\evil.example/x", "/\t\t//evil.example/y"]) {
    await assert.rejects(
      () => client.get(path),
      (error: unknown) => error instanceof AppError && error.code === "validation",
      `path ${JSON.stringify(path)} must be refused`,
    );
  }
  assert.equal(calls, 0, "no request is made for an escaping path");
  await client.get("/123/media");
  assert.equal(calls, 1, "a normal relative path still works");
});
