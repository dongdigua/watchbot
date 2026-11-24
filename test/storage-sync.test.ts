import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Storage } from "../src/storage.ts";
import { MemosSync } from "../src/memos/sync.ts";
import { MemosError, type Memo, type TrackingScope } from "../src/memos/client.ts";

const scope: TrackingScope = {
  space: "spaces/track",
  author: "users/owner",
  robot: "users/bot",
};
type Client = ConstructorParameters<typeof MemosSync>[1];

function client(overrides: Partial<Client>): Client {
  return {
    listTasks: async () => [memo],
    getTask: async () => memo,
    listComments: async () => [],
    setCommentPermissions: async (_scope, comment) => comment,
    ...overrides,
  };
}

const memo: Memo = {
  name: "memos/product",
  creator: scope.author,
  space: scope.space,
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

test("任务持久化修订与授权，重启后必须重新确认权限且不能自动改选范围", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-storage-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  first.applySnapshot([memo], 1000);
  const original = first.getTask(memo.name)!;
  assert.equal(original.revision, 1);
  assert.equal(original.nextCheckAt, 1000);
  assert.equal(original.needsAnalysis, true);
  assert.deepEqual(original.hostnames, ["example.com"]);
  first.close();

  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope({ ...scope });
  assert.throws(() => restored.bindScope({ ...scope, author: "users/other" }), /询问用户/);
  assert.throws(() => restored.assertCurrent(memo.name, 1), /授权未确认/);
  assert.equal(restored.getTask(memo.name)?.state, "tracking");
  restored.applySnapshot([memo], 2000);
  assert.equal(restored.assertCurrent(memo.name, 1).nextCheckAt, 1000);
});

test("正文变化更新修订；控制字段与显示元数据变化只同步不重启任务", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([{ ...memo, tags: ["track", "track/sub"] }], 1000);
  assert.deepEqual(storage.applySnapshot([{ ...memo, tags: [], updateTime: "new" }], 2000), []);
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, 1000);
  assert.deepEqual(storage.getTask(memo.name)?.memo.tags, []);
  const revised = {
    ...memo,
    content: "#track 新来源 https://www.example.com/",
  };
  assert.deepEqual(storage.applySnapshot([revised], 3000), [memo.name]);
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
  storage.applySnapshot([memo], 1000);
  const revision = { ...memo, content: "#track https://new.example/" };
  assert.throws(
    () =>
      storage.applySnapshot(
        [revision, { ...memo, name: "memos/foreign", creator: "users/other" }],
        2000,
      ),
    /绑定范围/,
  );
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.deepEqual(storage.getTask(memo.name)?.hostnames, ["example.com"]);
  assert.throws(() => storage.applySnapshot([revision, revision], 2000), /重复任务/);
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.deepEqual(storage.applySnapshot([], 3000), [memo.name]);
  assert.equal(storage.getTask(memo.name)?.state, "inactive");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
  assert.deepEqual(storage.applySnapshot([], 4000), []);
  assert.equal(storage.getTask(memo.name)?.revision, 2);
  storage.applySnapshot([memo], 5000);
  assert.equal(storage.getTask(memo.name)?.revision, 3);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
});

test("缺少有效来源进入待补充，加入来源后恢复；评论不作为独立任务存储", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([{ ...memo, content: "#track 关注产品" }], 1000);
  assert.equal(storage.getTask(memo.name)?.state, "awaiting");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
  storage.applySnapshot([memo], 2000);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.throws(() => storage.observe({ ...memo, parent: "memos/parent" }, 3000), /绑定范围/);
});

test("正文更新立即撤销旧执行，工具与结果保存可复用同一修订检查", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  let current = memo;
  const sync = new MemosSync(storage, client({ getTask: async () => current }), scope);
  await sync.poll(1000);
  const execution = sync.execution(storage.getTask(memo.name)!);
  execution.assertCurrent();
  current = { ...memo, content: "#track https://new.example/" };
  await sync.revalidate(memo.name, 2000);
  assert.equal(execution.signal.aborted, true);
  assert.throws(execution.assertCurrent, /修订已失效/);
  assert.deepEqual(storage.getTask(memo.name)?.hostnames, ["new.example"]);
  execution.close();
  const next = sync.execution(storage.getTask(memo.name)!);
  next.assertCurrent();
  sync.suspend(memo.name);
  assert.equal(next.signal.aborted, true);
  assert.equal(storage.getTask(memo.name)?.verified, false);
  next.close();
  await sync.poll(5000);
  const restored = sync.execution(storage.getTask(memo.name)!);
  sync.cancelAll();
  assert.equal(restored.signal.aborted, true);
  restored.close();
});

test("分页或认证失败不伪装成任务删除，但停止依赖旧授权的工作", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  let failure = false;
  const sync = new MemosSync(
    storage,
    client({
      listTasks: async () => {
        if (failure) throw new MemosError(503);
        return [memo];
      },
    }),
    scope,
  );
  await sync.poll(1000);
  const execution = sync.execution(storage.getTask(memo.name)!);
  failure = true;
  await assert.rejects(sync.poll(2000), /503/);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.equal(storage.getTask(memo.name)?.revision, 1);
  assert.equal(storage.getTask(memo.name)?.verified, false);
  assert.equal(execution.signal.aborted, true);
  assert.throws(execution.assertCurrent, /授权未确认/);
  execution.close();
  failure = false;
  await sync.poll(3000);
  assert.equal(storage.assertCurrent(memo.name, 1).nextCheckAt, 1000);
});

test("逐条重读的 403、404 和无效范围停用任务，暂时故障仅暂停授权", async (t) => {
  for (const status of [404, 503, 0]) {
    const storage = database();
    t.after(() => storage.close());
    const sync = new MemosSync(
      storage,
      client({
        getTask: async () => {
          if (status) throw new MemosError(status);
          return undefined;
        },
      }),
      scope,
    );
    await sync.poll(1000);
    const execution = sync.execution(storage.getTask(memo.name)!);
    if ([404, 0].includes(status)) {
      assert.equal(await sync.revalidate(memo.name, 2000), undefined);
      assert.equal(storage.getTask(memo.name)?.state, "inactive");
    } else {
      await assert.rejects(sync.revalidate(memo.name, 2000), MemosError);
      assert.equal(storage.getTask(memo.name)?.state, "tracking");
      assert.equal(storage.getTask(memo.name)?.verified, false);
    }
    assert.equal(execution.signal.aborted, true);
    execution.close();
  }
});

test("列表同步与执行前重读串行，防止迟到旧列表覆盖刚观察到的修订", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  const current = { ...memo, content: "#track https://new.example/" };
  const sync = new MemosSync(
    storage,
    client({
      listTasks: async () => {
        order.push("list");
        await gate;
        return [memo];
      },
      getTask: async () => {
        order.push("get");
        return current;
      },
    }),
    scope,
  );
  const polling = sync.poll(1000);
  const revalidation = sync.revalidate(memo.name, 2000);
  await Promise.resolve();
  assert.deepEqual(order, ["list"]);
  release();
  await Promise.all([polling, revalidation]);
  assert.deepEqual(order, ["list", "get"]);
  assert.equal(storage.getTask(memo.name)?.revision, 2);
  assert.deepEqual(storage.getTask(memo.name)?.hostnames, ["new.example"]);
  await assert.rejects(sync.revalidate("memos/unbound", 3000), /未绑定/);
});
