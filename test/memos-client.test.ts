import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import {
  MemosClient,
  MemosError,
  type TrackingScope,
} from "../src/memos/client.ts";

const space = "spaces/track";
const author = "users/owner";
const scope: TrackingScope = { robot: "users/bot", spaces: [space] };
const task = {
  name: "memos/product",
  creator: author,
  space: space,
  content: "等正式发售 https://example.com/product",
  visibility: "SPACE",
  state: "NORMAL",
  tags: [],
};

type Reply = {
  body?: unknown;
  status?: number;
  headers?: Record<string, string>;
};
async function fixture(
  t: TestContext,
  handler: (url: URL, req: IncomingMessage) => Reply,
) {
  const requests: URL[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture.test");
    requests.push(url);
    const result = handler(url, req);
    res.writeHead(result.status ?? 200, {
      "content-type": "application/json",
      ...result.headers,
    });
    res.end(JSON.stringify(result.body ?? {}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { client: new MemosClient(base, "test-secret"), requests, base };
}

function identity(url: URL): Reply {
  if (url.pathname === "/api/auth/me")
    return {
      body: { user: { name: scope.robot, role: "USER", state: "NORMAL" } },
    };
  if (url.pathname === "/api/spaces")
    return {
      body: {
        spaces: [
          { name: space, currentUserRole: "USER" },
          { name: "spaces/other", currentUserRole: "USER" },
          { name: "spaces/guest", currentUserRole: "GUEST" },
        ],
      },
    };
  throw new Error("意外请求");
}

test("发现机器人以 Space User 身份加入的全部 Space，不请求任何笔记", async (t) => {
  const { client, requests } = await fixture(t, (url, req) => {
    assert.equal(req.headers.authorization, "Bearer test-secret");
    return identity(url);
  });
  assert.deepEqual(await client.discoverScope(), {
    robot: scope.robot,
    spaces: ["spaces/other", space],
  });
  assert.deepEqual(
    requests.map((url) => url.pathname),
    ["/api/auth/me", "/api/spaces"],
  );
});

test("管理员机器人、无可跟踪 Space 和畸形响应不猜测范围", async (t) => {
  for (const kind of ["admin", "empty", "guest", "malformed"]) {
    const { client } = await fixture(t, (url) => {
      if (kind === "admin" && url.pathname === "/api/auth/me")
        return {
          body: { user: { name: scope.robot, role: "ADMIN", state: "NORMAL" } },
        };
      if (kind === "empty" && url.pathname === "/api/spaces")
        return { body: { spaces: [] } };
      if (kind === "guest" && url.pathname === "/api/spaces")
        return {
          body: { spaces: [{ name: space, currentUserRole: "GUEST" }] },
        };
      if (kind === "malformed" && url.pathname === "/api/spaces")
        return { body: { spaces: [{}] } };
      return identity(url);
    });
    await assert.rejects(
      client.discoverScope(),
      /普通账户|没有以 Space User 身份加入|资源标识无效/,
    );
  }
});

test("每页均限制 Space 并排除机器人自有笔记；不按标签筛选，完整分页后才返回有效顶层任务", async (t) => {
  const { client, requests } = await fixture(t, (url) => {
    assert.equal(url.pathname, "/api/memos");
    assert.equal(
      url.searchParams.get("filter"),
      'space == "spaces/track" && parent == null',
    );
    assert.equal(url.searchParams.get("state"), "NORMAL");
    if (!url.searchParams.get("pageToken"))
      return { body: { memos: [task], nextPageToken: "next-page" } };
    assert.equal(url.searchParams.get("pageToken"), "next-page");
    return {
      body: {
        memos: [
          { ...task, name: "memos/comment", parent: task.name },
          { ...task, name: "memos/other-space", space: "spaces/other" },
          { ...task, name: "memos/other-author", creator: "users/other" },
          { ...task, name: "memos/robot-note", creator: scope.robot },
          {
            ...task,
            name: "memos/hierarchical-tag",
            content: "#track/sub 等正式发售 https://example.com/product",
            tags: ["track", "track/sub"],
          },
          { ...task, name: "memos/unrelated-tag", tags: ["tracking"] },
          { ...task, name: "memos/omitted-tags", tags: undefined },
          { ...task, name: "memos/archived", state: "ARCHIVED" },
          { ...task, name: "memos/private", visibility: "PRIVATE" },
          { ...task, name: "memos/protected", visibility: "PROTECTED" },
          { ...task, name: "memos/public", visibility: "PUBLIC" },
        ],
      },
    };
  });
  assert.deepEqual(
    (await client.listTasks(scope, space)).map((memo) => memo.name),
    [
      task.name,
      "memos/other-author",
      "memos/hierarchical-tag",
      "memos/unrelated-tag",
      "memos/omitted-tags",
      "memos/protected",
      "memos/public",
    ],
  );
  assert.equal(requests.length, 2);
});

test("按 Space 列出：单个 Space 的失败不污染其他 Space 的结果", async (t) => {
  const { client, requests } = await fixture(t, (url) => {
    const filter = url.searchParams.get("filter") ?? "";
    if (filter.includes("spaces/second")) return { status: 503 };
    assert.equal(filter, 'space == "spaces/track" && parent == null');
    return { body: { memos: [task] } };
  });
  // 调用方逐 Space 处理：坏的 Space 抛出，好的 Space 照常拿到完整集合。
  await assert.rejects(client.listTasks(scope, "spaces/second"), /HTTP 503/);
  assert.deepEqual(
    (await client.listTasks(scope, space)).map((memo) => memo.name),
    [task.name],
  );
  assert.equal(requests.length, 2);
  // 响应里混入其他 Space 的笔记时不得当作本次结果。
  const { client: misplaced } = await fixture(t, () => ({
    body: { memos: [{ ...task, space: "spaces/other" }] },
  }));
  assert.deepEqual(await misplaced.listTasks(scope, space), []);
});

test("后续分页失败、重复游标及畸形结果不返回不完整任务集合", async (t) => {
  for (const kind of ["failure", "loop", "malformed"]) {
    const { client } = await fixture(t, (url) => {
      if (kind === "malformed")
        return { body: { memos: [{ ...task, parent: false }] } };
      if (!url.searchParams.get("pageToken"))
        return { body: { memos: [task], nextPageToken: "cursor" } };
      if (kind === "failure") return { status: 503 };
      return { body: { memos: [], nextPageToken: "cursor" } };
    });
    await assert.rejects(
      client.listTasks(scope, space),
      /503|游标重复|字段无效/,
    );
  }
});

test("重读任务核对当前控制字段，不把已撤销任务当作有效授权", async (t) => {
  let current = { ...task, tags: ["track"] };
  const { client } = await fixture(t, (url) => {
    assert.equal(url.pathname, "/api/memos/product");
    return { body: current };
  });
  assert.equal((await client.getTask(scope, task.name))?.content, task.content);
  current = { ...task, tags: [] };
  assert.ok(await client.getTask(scope, task.name), "移除标签不撤销任务");
  current = { ...task, space: "spaces/other" };
  assert.equal(await client.getTask(scope, task.name), undefined);
  current = { ...task, name: "memos/wrong" };
  await assert.rejects(client.getTask(scope, task.name), /其他笔记/);
});

test("评论使用 parent 筛选并完整分页，不额外限制作者或 Space", async (t) => {
  const parent = { ...task, parent: "", updateTime: "" };
  const comment = {
    ...parent,
    name: "memos/reply",
    parent: task.name,
    creator: scope.robot,
    space: "",
  };
  const { client, requests } = await fixture(t, (url) => {
    assert.equal(url.pathname, "/api/memos");
    assert.equal(url.searchParams.get("filter"), 'parent == "memos/product"');
    assert.equal(url.searchParams.get("state"), "NORMAL");
    assert.equal(url.searchParams.get("orderBy"), "name asc");
    if (!url.searchParams.get("pageToken"))
      return { body: { memos: [comment], nextPageToken: "next-page" } };
    assert.equal(url.searchParams.get("pageToken"), "next-page");
    return {
      body: {
        memos: [{ ...comment, name: "memos/author-reply", creator: author }],
      },
    };
  });
  assert.deepEqual(
    (await client.listComments(scope, parent)).map((memo) => memo.name),
    ["memos/reply", "memos/author-reply"],
  );
  assert.equal(requests.length, 2);
});

test("评论列表允许空结果，拒绝其他父任务的评论或后续分页失败", async (t) => {
  const parent = { ...task, parent: "", updateTime: "" };
  for (const kind of ["empty", "wrong-parent", "failure"]) {
    const { client } = await fixture(t, (url) => {
      if (kind === "empty") return { body: {} };
      if (kind === "wrong-parent")
        return { body: { memos: [{ ...parent, parent: "memos/other" }] } };
      if (!url.searchParams.get("pageToken"))
        return { body: { memos: [], nextPageToken: "next-page" } };
      return { status: 503 };
    });
    if (kind === "empty")
      assert.deepEqual(await client.listComments(scope, parent), []);
    else
      await assert.rejects(client.listComments(scope, parent), /其他任务|503/);
  }
});

test("读取时还原 Memos 纯文本模式在链接冒号前加的反斜杠", async (t) => {
  const { client } = await fixture(t, () => ({
    body: {
      ...task,
      content: "等正式发售 https\\://example.com/product",
    },
  }));
  assert.equal((await client.getTask(scope, task.name))?.content, task.content);
});

test("阻止资源路径注入与重定向，错误不携带服务地址、凭据或响应正文", async (t) => {
  const { client, requests, base } = await fixture(t, () => ({
    status: 302,
    headers: { location: "http://untrusted.invalid/" },
    body: { secret: "test-secret" },
  }));
  await assert.rejects(
    client.getTask(scope, "memos/../../auth/me"),
    /资源标识无效/,
  );
  assert.equal(requests.length, 0);
  await assert.rejects(client.listTasks(scope, space), (error: unknown) => {
    assert.ok(error instanceof MemosError);
    assert.ok(!String(error).includes(base));
    assert.ok(!String(error).includes("test-secret"));
    assert.ok(!String(error).includes("untrusted.invalid"));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(requests.length, 1);
});

test("失败请求保留方法与相对路径，不包含地址、查询参数或响应正文", async (t) => {
  const { client, base } = await fixture(t, () => ({
    status: 404,
    body: { message: "upstream-secret" },
  }));
  const id = `rml-${"a".repeat(32)}`;
  const operations = [
    [() => client.listTasks(scope, space), "GET api/memos"],
    [() => client.getTask(scope, task.name), "GET api/memos/product"],
    [
      () => client.listComments(scope, { ...task, parent: "", updateTime: "" }),
      "GET api/memos",
    ],
    [
      () =>
        client.createComment(
          scope,
          { ...task, parent: "", updateTime: "" },
          id,
          "测试",
        ),
      "POST api/memos",
    ],
  ] as const;
  for (const [operation, request] of operations) {
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof MemosError);
      assert.equal(error.status, 404);
      assert.equal(error.request, request);
      for (const secret of [base, "test-secret", "upstream-secret", id])
        assert.ok(!`${error.message} ${error.request}`.includes(secret));
      return true;
    });
  }
});

test("Memos 认证失败保留状态码，取消保持 AbortError", async (t) => {
  const { client } = await fixture(t, () => ({
    status: 401,
    body: { detail: "test-secret" },
  }));
  await assert.rejects(
    client.discoverScope(),
    (error: unknown) => error instanceof MemosError && error.status === 401,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(client.listTasks(scope, space, controller.signal), {
    name: "AbortError",
  });
});

test("网络错误保留底层原因以便排查", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = () =>
    Promise.reject(
      new TypeError("fetch failed", {
        cause: new Error("connect ECONNREFUSED 127.0.0.1:5230"),
      }),
    );
  try {
    const client = new MemosClient("http://memos.test", "test-secret");
    await assert.rejects(client.discoverScope(), (error: unknown) => {
      assert.ok(error instanceof MemosError);
      assert.match(error.message, /ECONNREFUSED/);
      assert.equal(error.request, "GET api/auth/me");
      assert.equal(error.cause, undefined);
      return true;
    });
  } finally {
    globalThis.fetch = original;
  }
});
