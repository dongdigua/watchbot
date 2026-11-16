import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DAY_MS, nextCheckAt } from "../src/scheduler.ts";
import { Storage } from "../src/storage.ts";
import type { Memo, TrackingScope } from "../src/memos/client.ts";

const scope: TrackingScope = {
  space: "spaces/track",
  author: "users/owner",
  robot: "users/bot",
};
const memo: Memo = {
  name: "memos/product",
  creator: scope.author,
  space: scope.space,
  content: "#track https://example.com/",
  visibility: "SPACE",
  state: "NORMAL",
  tags: ["track"],
  parent: "",
  updateTime: "",
};
const now = Date.parse("2028-01-31T01:00:00Z");

function database() {
  const storage = new Storage(":memory:");
  storage.bindScope(scope);
  return storage;
}

test("模型独立决定检查周期，仅限制在 1–30 天，日历月底和时间窗口不叠加规则", () => {
  for (const [proposed, actual] of [
    [0, 1],
    [-5, 1],
    [1, 1],
    [1.5, 1.5],
    [7, 7],
    [30, 30],
    [90, 30],
  ]) {
    assert.equal(
      nextCheckAt({ intervalDays: proposed, reason: "由当前证据决定" }, now),
      now + actual * DAY_MS,
    );
  }
  assert.equal(
    new Date(
      nextCheckAt({ intervalDays: 30, reason: "等待后续公告" }, now),
    ).toISOString(),
    "2028-03-01T01:00:00.000Z",
  );
  for (const intervalDays of [NaN, Infinity, -Infinity]) {
    assert.throws(
      () => nextCheckAt({ intervalDays, reason: "无效" }, now),
      /有效间隔/,
    );
  }
  assert.throws(
    () => nextCheckAt({ intervalDays: 5, reason: "  " }, now),
    /原因/,
  );
  assert.throws(
    () => nextCheckAt({ intervalDays: 5, reason: "原因" }, NaN),
    /基准时间/,
  );
});

test("原子领取最早到期任务且全局低并发；待补充任务先完成一次澄清", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot(
    [
      memo,
      { ...memo, name: "memos/second" },
      { ...memo, name: "memos/no-source", content: "#track 没有来源" },
    ],
    now,
  );
  const clarification = storage.claimDue(now - 1)!;
  assert.equal(clarification.task, "memos/no-source");
  storage.completeRun(
    clarification.id,
    {
      goal: "等待明确目标",
      goalChange: "new",
      observation: "needs_input",
      summary: "缺少来源",
      notification: null,
      question: "请补充来源",
      nextCheck: null,
      evidence: [],
      timeClues: [],
    },
    [],
    now - 1,
  );
  assert.equal(storage.claimDue(now - 1), undefined);
  const first = storage.claimDue(now)!;
  assert.equal(first.task, memo.name);
  assert.equal(storage.claimDue(now), undefined);
  storage.scheduleRun(
    first.id,
    { intervalDays: 5, reason: "等候官方后续信息" },
    now,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 5 * DAY_MS);
  assert.equal(storage.getRun(first.id)?.state, "finished");
  const second = storage.claimDue(now)!;
  assert.equal(second.task, "memos/second");
  storage.scheduleRun(second.id, { intervalDays: 20, reason: "还需等待" }, now);
  assert.equal(storage.claimDue(now + DAY_MS), undefined);
  assert.equal(storage.claimDue(now + 5 * DAY_MS)?.task, memo.name);
});

test("模型计划及原因持久化；无效计划不能结束运行或覆盖原计划", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([memo], now);
  const run = storage.claimDue(now)!;
  assert.throws(
    () =>
      storage.scheduleRun(run.id, { intervalDays: NaN, reason: "计划" }, now),
    /有效间隔/,
  );
  assert.equal(storage.getRun(run.id)?.state, "running");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  storage.scheduleRun(
    run.id,
    { intervalDays: 999, reason: "  等待正式销售  " },
    now,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 30 * DAY_MS);
  assert.equal(storage.getTask(memo.name)?.scheduleReason, "等待正式销售");
  assert.throws(
    () =>
      storage.scheduleRun(run.id, { intervalDays: 2, reason: "重复提交" }, now),
    /已结束/,
  );
});

test("旧修订和未知授权不能提交新计划；失败与取消分别记录且不覆盖生命周期", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([memo], now);
  const stale = storage.claimDue(now)!;
  storage.observe({ ...memo, content: "#track https://new.example/" }, now + 1);
  assert.throws(
    () =>
      storage.scheduleRun(
        stale.id,
        { intervalDays: 3, reason: "旧计划" },
        now + 1,
      ),
    /修订已失效/,
  );
  storage.cancelRun(stale.id, now + 1);
  assert.equal(storage.getRun(stale.id)?.state, "cancelled");
  const run = storage.claimDue(now + 1)!;
  storage.suspend(memo.name);
  assert.throws(
    () =>
      storage.scheduleRun(
        run.id,
        { intervalDays: 3, reason: "旧授权" },
        now + 2,
      ),
    /授权未确认/,
  );
  storage.cancelRun(run.id, now + 2);
  assert.equal(storage.claimDue(now + 2), undefined);
});

test("故障重试时间独立于模型业务周期，失败不冒充有效观察或重新排业务计划", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([memo], now);
  const first = storage.claimDue(now)!;
  assert.throws(() => storage.failRun(first.id, "network", now, now), /晚于/);
  storage.failRun(first.id, "network", now, now + 60000);
  assert.equal(storage.getRun(first.id)?.errorCode, "network");
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  assert.equal(storage.claimDue(now + 59999), undefined);
  const retry = storage.claimDue(now + 60000)!;
  assert.ok(retry && retry.id !== first.id);
  storage.scheduleRun(
    retry.id,
    { intervalDays: 12, reason: "有效结果后重新安排" },
    now + 60000,
  );
  assert.equal(
    storage.getTask(memo.name)?.nextCheckAt,
    now + 60000 + 12 * DAY_MS,
  );
});

test("重启恢复中断工作；已保存模型计划不丢失，也不重放每个错过周期", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-scheduler-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  first.applySnapshot([memo], now);
  const planned = first.claimDue(now)!;
  first.scheduleRun(planned.id, { intervalDays: 3, reason: "三天后检查" }, now);
  const interrupted = first.claimDue(now + 3 * DAY_MS)!;
  first.close();

  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope(scope);
  assert.equal(restored.getRun(interrupted.id)?.state, "interrupted");
  assert.equal(restored.claimDue(now + 100 * DAY_MS), undefined);
  restored.applySnapshot([memo], now + 100 * DAY_MS);
  assert.equal(restored.getTask(memo.name)?.scheduleReason, "三天后检查");
  const recovered = restored.claimDue(now + 100 * DAY_MS)!;
  restored.scheduleRun(
    recovered.id,
    { intervalDays: 7, reason: "按当前信息重新计划" },
    now + 100 * DAY_MS,
  );
  assert.equal(restored.claimDue(now + 100 * DAY_MS), undefined);
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, now + 107 * DAY_MS);
});
