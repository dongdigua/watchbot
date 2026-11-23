import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DAY_MS,
  minimumInterval,
  nextCheckAt,
  normalizeCheckPlan,
} from "../src/scheduler.ts";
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

test("模型用时长字符串决定周期，仅限制在 12 小时至 30 天，不叠加日历规则", () => {
  for (const [interval, milliseconds] of [
    ["0s", DAY_MS / 2],
    ["-5d", DAY_MS / 2],
    ["45m", DAY_MS / 2],
    ["12h", DAY_MS / 2],
    ["1.5d", 1.5 * DAY_MS],
    ["7d", 7 * DAY_MS],
    ["30d", 30 * DAY_MS],
    ["90d", 30 * DAY_MS],
    ["13h30m", 13.5 * 3_600_000],
    ["12h1m30s500ms", 12 * 3_600_000 + 90_500],
  ] as const) {
    assert.equal(
      nextCheckAt({ interval, reason: "由当前证据决定" }, now),
      now + milliseconds,
    );
  }
  assert.equal(
    new Date(
      nextCheckAt({ interval: "30d", reason: "等待后续公告" }, now),
    ).toISOString(),
    "2028-03-01T01:00:00.000Z",
  );
  for (const interval of [
    "",
    "未知",
    "NaN",
    "Infinity",
    "1e999h",
    "1".repeat(101),
  ]) {
    assert.throws(
      () => nextCheckAt({ interval, reason: "无效" }, now),
      /有效间隔/,
    );
  }
  assert.throws(
    () => nextCheckAt({ interval: "5d", reason: "  " }, now),
    /原因/,
  );
  for (const [interval, expected] of [
    ["45m", "12h"],
    ["13h30m", "13h30m"],
    ["90d", "30d"],
  ]) {
    assert.equal(
      normalizeCheckPlan({ interval, reason: "计划" }).interval,
      expected,
    );
  }
});

test("最小间隔取最新正文或作者评论中的最后一个有效设置，删除后重新计算", () => {
  const body = {
    ...memo,
    content: `${memo.content} min_interval(2h) min_interval(1h30m)`,
    updateTime: "2028-01-31T01:00:00Z",
  };
  const older = {
    ...memo,
    name: "memos/older",
    parent: memo.name,
    content: "min_interval(5m)",
    updateTime: "2028-01-31T00:00:00Z",
  };
  const newer = {
    ...older,
    name: "memos/newer",
    content: "min_interval(10m)",
    updateTime: "2028-01-31T02:00:00Z",
  };
  assert.equal(minimumInterval(body, [newer, older]), "10m");
  assert.equal(minimumInterval(body, [older]), "1h30m");
  assert.equal(
    minimumInterval(body, [{ ...newer, content: "min_interval(abc)" }]),
    "1h30m",
  );
  assert.equal(minimumInterval(memo, [older]), "5m");
  assert.equal(minimumInterval(memo), "12h");
  assert.equal(
    minimumInterval({ ...body, updateTime: "2028-01-31T03:00:00Z" }, [newer]),
    "1h30m",
  );
  assert.equal(
    minimumInterval(memo, [
      { ...newer, creator: "users/bot" },
      { ...newer, creator: "users/other" },
      { ...newer, parent: "memos/another" },
    ]),
    "12h",
  );
  for (const value of [
    "",
    "0s",
    "-1m",
    "31d",
    "Infinity",
    "1e999h",
    '"10m"',
    "'10m'",
    "0.001ms",
    "1".repeat(101),
  ]) {
    assert.equal(
      minimumInterval({ ...memo, content: `min_interval(${value})` }),
      "12h",
    );
  }
  assert.equal(
    minimumInterval({ ...memo, content: "min_interval(1 hr 30 mins)" }),
    "1 hr 30 mins",
  );
  assert.equal(
    nextCheckAt({ interval: "1s", reason: "急事" }, now, "10m"),
    now + 600_000,
  );
  assert.equal(
    nextCheckAt({ interval: "13h", reason: "正常" }, now, "1d"),
    now + DAY_MS,
  );
});

test("正文和评论设置变化触发重新规划，持久化使用当前下限，删除后恢复默认", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const body = { ...memo, content: `${memo.content} min_interval(10m)` };
  storage.applySnapshot([body], now);
  const result = {
    goal: "等待发售",
    goalChange: "new" as const,
    observation: "uncertain" as const,
    summary: "尚未发售",
    notification: null,
    question: null,
    nextCheck: { interval: "1m", reason: "及时检查" },
    evidence: [],
  };
  storage.completeRun(storage.claimDue(now)!.id, result, [], now);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 600_000);
  const comment = {
    ...memo,
    name: "memos/minimum",
    parent: memo.name,
    content: "min_interval(2m)",
    updateTime: "2028-01-31T02:00:00Z",
  };
  storage.recordComments(storage.getTask(memo.name)!, [comment], now + 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1);
  storage.completeRun(
    storage.claimDue(now + 1)!.id,
    { ...result, goalChange: "same" },
    [],
    now + 1,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1 + 120_000);
  storage.recordComments(storage.getTask(memo.name)!, [], now + 2);
  storage.completeRun(
    storage.claimDue(now + 2)!.id,
    { ...result, goalChange: "same" },
    [],
    now + 2,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 2 + 600_000);
  storage.observe(memo, now + 3);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 3);
  storage.completeRun(
    storage.claimDue(now + 3)!.id,
    { ...result, goalChange: "same" },
    [],
    now + 3,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 3 + DAY_MS / 2);
});

test("正文或评论仅更新时间变化时，也会按最新设置重新规划", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const body = {
    ...memo,
    content: `${memo.content} min_interval(10m)`,
    updateTime: "2028-01-31T01:00:00Z",
  };
  const comment = {
    ...memo,
    name: "memos/minimum",
    parent: memo.name,
    content: "min_interval(2m)",
    updateTime: "2028-01-31T02:00:00Z",
  };
  const plan = { interval: "1s", reason: "调试" };
  storage.applySnapshot([body], now);
  storage.recordComments(storage.getTask(memo.name)!, [comment], now);
  storage.scheduleRun(storage.claimDue(now)!.id, plan, now);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 120_000);
  assert.ok(
    storage.observe({ ...body, updateTime: "2028-01-31T03:00:00Z" }, now + 1),
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1);
  storage.scheduleRun(storage.claimDue(now + 1)!.id, plan, now + 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1 + 600_000);
  assert.ok(
    storage.recordComments(
      storage.getTask(memo.name)!,
      [{ ...comment, updateTime: "2028-01-31T04:00:00Z" }],
      now + 2,
    ),
  );
  storage.scheduleRun(storage.claimDue(now + 2)!.id, plan, now + 2);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 2 + 120_000);
});

test("重启按各任务的正文和评论恢复最小间隔，保留用户的短周期", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-minimum-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  const body = { ...memo, content: `${memo.content} min_interval(5m)` };
  first.applySnapshot([body], now);
  const comment = {
    ...memo,
    name: "memos/minimum",
    parent: memo.name,
    content: "min_interval(2m)",
    updateTime: "2028-01-31T02:00:00Z",
  };
  first.recordComments(first.getTask(memo.name)!, [comment], now);
  first.scheduleRun(
    first.claimDue(now)!.id,
    { interval: "1s", reason: "调试" },
    now,
  );
  first.close();
  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope(scope);
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, now + 120_000);
  restored.applySnapshot([body], now + 1);
  assert.equal(restored.claimDue(now + 119_999), undefined);
  assert.ok(restored.claimDue(now + 120_000));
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
    { interval: "5d", reason: "等候官方后续信息" },
    now,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 5 * DAY_MS);
  assert.equal(storage.getRun(first.id)?.state, "finished");
  const second = storage.claimDue(now)!;
  assert.equal(second.task, "memos/second");
  storage.scheduleRun(second.id, { interval: "20d", reason: "还需等待" }, now);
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
      storage.scheduleRun(run.id, { interval: "无效", reason: "计划" }, now),
    /有效间隔/,
  );
  assert.equal(storage.getRun(run.id)?.state, "running");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  storage.scheduleRun(
    run.id,
    { interval: "999d", reason: "  等待正式销售  " },
    now,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 30 * DAY_MS);
  assert.equal(storage.getTask(memo.name)?.scheduleReason, "等待正式销售");
  assert.throws(
    () =>
      storage.scheduleRun(run.id, { interval: "2d", reason: "重复提交" }, now),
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
        { interval: "3d", reason: "旧计划" },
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
        { interval: "3d", reason: "旧授权" },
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
  storage.failRun(first.id, "network", now, now + 60000);
  assert.equal(storage.getRun(first.id)?.errorCode, "network");
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  assert.equal(storage.claimDue(now + 59999), undefined);
  const retry = storage.claimDue(now + 60000)!;
  assert.ok(retry && retry.id !== first.id);
  storage.scheduleRun(
    retry.id,
    { interval: "12d", reason: "有效结果后重新安排" },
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
  first.scheduleRun(planned.id, { interval: "3d", reason: "三天后检查" }, now);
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
    { interval: "7d", reason: "按当前信息重新计划" },
    now + 100 * DAY_MS,
  );
  assert.equal(restored.claimDue(now + 100 * DAY_MS), undefined);
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, now + 107 * DAY_MS);
});
