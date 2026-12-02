import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Storage } from "../src/storage.ts";
import { prepareTask, type TaskClient } from "../src/memos/sync.ts";
import {
  MemosError,
  type Memo,
  type TrackingScope,
} from "../src/memos/client.ts";

const space = "spaces/track";
const author = "users/owner";
const scope: TrackingScope = { robot: "users/bot", spaces: [space] };

function client(overrides: Partial<TaskClient>): TaskClient {
  return {
    listTasks: async () => [memo],
    getTask: async () => memo,
    listComments: async () => [],
    setCommentPermissions: async (_scope, comment) => comment,
    ...overrides,
  };
}

/**
 * 与 main.ts 的同步一致：逐 Space 提交完整列表，
 * 缺失任务只在本次提交的 Space 内停用，其他 Space 不受影响。
 */
async function sync(
  storage: Storage,
  c: TaskClient,
  now: number,
): Promise<void> {
  for (const item of scope.spaces)
    storage.applySnapshot([item], await c.listTasks(scope, item), now);
}

const memo: Memo = {
  name: "memos/product",
  creator: author,
  space: space,
  content: "等待正式开放购买 https://example.com/product",
  visibility: "SPACE",
  state: "NORMAL",
  tags: [],
  parent: "",
  updateTime: "",
};

function database() {
  const storage = new Storage(":memory:");
  storage.bindScope(scope);
  return storage;
}

test("任务持久化修订与授权，重启后不能自动改选范围", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-storage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  first.applySnapshot([space], [memo], 1000);
  const original = first.getTask(memo.name)!;
  assert.equal(original.revision, 1);
  assert.equal(original.nextCheckAt, 1000);
  assert.equal(original.needsAnalysis, true);
  assert.equal(original.cycle, 1);
  assert.deepEqual(original.hostnames, ["example.com"]);
  first.close();

  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope({ ...scope });
  assert.throws(
    () => restored.bindScope({ ...scope, robot: "users/other" }),
    /询问用户/,
  );
  assert.equal(restored.getTask(memo.name)?.state, "tracking");
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, 1000);
  restored.applySnapshot([space], [memo], 2000);
  assert.equal(restored.assertCurrent(memo.name, 1).nextCheckAt, 1000);
});

test("多 Space 各自独立提交：缺失只停用本 Space，重新出现自动恢复追踪", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-scopes-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const second = "spaces/second";
  const other = { ...memo, name: "memos/second", space: second };
  const two = { robot: scope.robot, spaces: [space, second] };
  const storage = new Storage(path);
  t.after(() => storage.close());
  storage.bindScope(two);
  storage.applySnapshot(two.spaces, [memo, other], 1000);
  assert.equal(storage.getTask(other.name)?.state, "tracking");

  // 一个 Space 的完整列表为空：只停用它的任务，另一个 Space 不受影响。
  assert.deepEqual(storage.applySnapshot([space], [], 2000), [memo.name]);
  assert.equal(storage.getTask(memo.name)?.state, "inactive");
  assert.equal(storage.getTask(other.name)?.state, "tracking");

  // 笔记重新出现即恢复追踪，不需要人工处理。
  assert.deepEqual(storage.applySnapshot([space], [memo], 3000), [memo.name]);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");

  // 重启后发现少了一个 Space：该 Space 的任务由动作前重读停用。
  storage.bindScope(scope);
  assert.equal(
    await prepareTask(
      storage,
      client({ getTask: async () => undefined }),
      scope,
      other.name,
      4000,
    ),
    undefined,
  );
  assert.equal(storage.getTask(other.name)?.state, "inactive");
});

test("正文变化更新修订；控制字段与显示元数据变化只同步不重启任务", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot(
    [space],
    [{ ...memo, tags: ["track", "track/sub"] }],
    1000,
  );
  assert.deepEqual(
    storage.applySnapshot(
      [space],
      [{ ...memo, tags: [], updateTime: "new" }],
      2000,
    ),
    [],
  );
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, 1000);
  assert.deepEqual(storage.getTask(memo.name)?.memo.tags, []);
  const revised = {
    ...memo,
    content: "#track 新来源 https://www.example.com/",
  };
  assert.deepEqual(storage.applySnapshot([space], [revised], 3000), [
    memo.name,
  ]);
  assert.equal(storage.getTask(memo.name)?.revision, 2);
  assert.deepEqual(storage.getTask(memo.name)?.hostnames, ["www.example.com"]);
  assert.throws(() => storage.assertCurrent(memo.name, 1), /修订已失效/);
  storage.observe({ ...revised, visibility: "PROTECTED" }, 4000);
  assert.equal(storage.getTask(memo.name)?.revision, 2);
  assert.equal(storage.getTask(memo.name)?.memo.visibility, "PROTECTED");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, 3000);
});

test("同步集合原子提交；非法或重复项目使全部回滚，完整缺失才停用", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([space], [memo], 1000);
  const revision = { ...memo, content: "#track https://new.example/" };
  // 范围外：未绑定的 Space，以及机器人自己的笔记。
  for (const foreign of [
    { ...memo, name: "memos/foreign", space: "spaces/foreign" },
    { ...memo, name: "memos/robot-note", creator: scope.robot },
  ])
    assert.throws(
      () => storage.applySnapshot([space], [revision, foreign], 2000),
      /本次范围外|绑定范围/,
    );
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.deepEqual(storage.getTask(memo.name)?.hostnames, ["example.com"]);
  assert.throws(
    () => storage.applySnapshot([space], [revision, revision], 2000),
    /重复任务/,
  );
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.deepEqual(storage.applySnapshot([space], [], 3000), [memo.name]);
  assert.equal(storage.getTask(memo.name)?.state, "inactive");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
  assert.deepEqual(storage.applySnapshot([space], [], 4000), []);
  assert.equal(storage.getTask(memo.name)?.revision, 2);
  storage.applySnapshot([space], [memo], 5000);
  assert.equal(storage.getTask(memo.name)?.revision, 3);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
});

test("缺少有效来源进入待补充，加入来源后恢复；评论不作为独立任务存储", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot(
    [space],
    [{ ...memo, content: "#track 关注产品" }],
    1000,
  );
  assert.equal(storage.getTask(memo.name)?.state, "awaiting");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
  storage.applySnapshot([space], [memo], 2000);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.throws(
    () => storage.observe({ ...memo, parent: "memos/parent" }, 3000),
    /绑定范围/,
  );
});

test("动作前重读正文与作者评论：改动立即推进修订，机器人和其他作者评论不参与", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  let current: Memo | undefined = memo;
  const botComment = {
    ...memo,
    name: "memos/bot-comment",
    parent: memo.name,
    creator: scope.robot,
    content: "机器人结论",
  };
  const strangerComment = {
    ...botComment,
    name: "memos/stranger",
    creator: "users/other",
  };
  const prepare = () =>
    prepareTask(
      storage,
      client({
        getTask: async () => current,
        listComments: async () => [botComment, strangerComment],
      }),
      scope,
      memo.name,
      1000,
    );
  await sync(storage, client({}), 1000);
  const prepared = await prepare();
  assert.equal(prepared?.comments.length, 0, "只保存原作者评论");
  assert.equal(storage.getTask(memo.name)?.revision, 1);

  const authorComment = {
    ...memo,
    name: "memos/source",
    parent: memo.name,
    content: "来源：https://comment.example/product",
  };
  const changed = await prepareTask(
    storage,
    client({
      getTask: async () => current,
      listComments: async () => [authorComment],
    }),
    scope,
    memo.name,
    2000,
  );
  assert.equal(changed?.revision, 2);
  assert.deepEqual(changed?.hostnames, ["example.com", "comment.example"]);
  assert.equal(changed?.needsAnalysis, true);

  current = { ...memo, content: "#track https://new.example/" };
  const revalidated = await prepareTask(
    storage,
    client({ getTask: async () => current, listComments: async () => [] }),
    scope,
    memo.name,
    3000,
  );
  assert.deepEqual(revalidated?.hostnames, ["new.example"]);
  assert.throws(() => storage.assertCurrent(memo.name, 2), /修订已失效/);
  await assert.rejects(
    prepareTask(storage, client({}), scope, "memos/unbound", 4000),
    /未绑定/,
  );
});

test("重读的 403、404 与无效范围停用任务，暂时故障保留任务并抛出", async (t) => {
  for (const status of [404, 403, 503]) {
    const storage = database();
    t.after(() => storage.close());
    await sync(storage, client({}), 1000);
    const failing = client({
      getTask: async () => {
        throw new MemosError(status);
      },
    });
    if (status === 503) {
      await assert.rejects(
        prepareTask(storage, failing, scope, memo.name, 2000),
        MemosError,
      );
      assert.equal(storage.getTask(memo.name)?.state, "tracking");
      assert.equal(storage.getTask(memo.name)?.revision, 1);
    } else {
      assert.equal(
        await prepareTask(storage, failing, scope, memo.name, 2000),
        undefined,
      );
      assert.equal(storage.getTask(memo.name)?.state, "inactive");
    }
  }
});

test("机器人自有评论按实际差异同步权限，单条 404 不阻塞其余评论", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  await sync(storage, client({}), 1000);
  const shared = {
    ...memo,
    name: "memos/bot-ok",
    parent: memo.name,
    creator: scope.robot,
    content: "旧结论",
    visibility: "PRIVATE",
  };
  const missing = { ...shared, name: "memos/bot-missing" };
  const patched: string[] = [];
  const prepared = await prepareTask(
    storage,
    client({
      listComments: async () => [shared, missing],
      setCommentPermissions: async (_scope, comment) => {
        patched.push(comment.name);
        if (comment.name === missing.name) throw new MemosError(404);
        return { ...comment, visibility: memo.visibility };
      },
    }),
    scope,
    memo.name,
    1000,
  );
  assert.deepEqual(patched, [shared.name, missing.name]);
  assert.equal(prepared?.revision, 1, "评论权限维护不推进修订");
});

test("列表同步失败不伪装成任务删除，恢复后保留原计划", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  let failure = false;
  const flaky = client({
    listTasks: async () => {
      if (failure) throw new MemosError(503);
      return [memo];
    },
  });
  await sync(storage, flaky, 1000);
  failure = true;
  await assert.rejects(sync(storage, flaky, 2000), /503/);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  failure = false;
  await sync(storage, flaky, 3000);
  assert.equal(storage.assertCurrent(memo.name, 1).nextCheckAt, 1000);
});
