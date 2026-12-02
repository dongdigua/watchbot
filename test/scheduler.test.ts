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

const space = "spaces/track";
const author = "users/owner";
const scope: TrackingScope = { robot: "users/bot", spaces: [space] };
const memo: Memo = {
  name: "memos/product",
  creator: author,
  space: space,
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

const waiting = {
  observation: "uncertain" as const,
  changed: false,
  summary: "尚未发售",
  notes: "暂无消息",
  notification: null,
  question: null,
  nextCheck: { interval: "1m", reason: "及时检查" },
  evidence: [],
};

test("正文和评论设置变化触发重新规划，持久化使用当前下限，删除后恢复默认", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const body = { ...memo, content: `${memo.content} min_interval(10m)` };
  storage.applySnapshot([space], [body], now);
  storage.settle(storage.claimDue(now)!, waiting, [], now);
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
  storage.settle(storage.claimDue(now + 1)!, waiting, [], now + 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1 + 120_000);
  storage.recordComments(storage.getTask(memo.name)!, [], now + 2);
  storage.settle(storage.claimDue(now + 2)!, waiting, [], now + 2);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 2 + 600_000);
  storage.observe(memo, now + 3);
  storage.settle(storage.claimDue(now + 3)!, waiting, [], now + 3);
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
  storage.applySnapshot([space], [body], now);
  storage.recordComments(storage.getTask(memo.name)!, [comment], now);
  storage.schedule(storage.claimDue(now)!, plan, now);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 120_000);
  assert.ok(
    storage.observe({ ...body, updateTime: "2028-01-31T03:00:00Z" }, now + 1),
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1);
  storage.schedule(storage.claimDue(now + 1)!, plan, now + 1);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 1 + 600_000);
  assert.ok(
    storage.recordComments(
      storage.getTask(memo.name)!,
      [{ ...comment, updateTime: "2028-01-31T04:00:00Z" }],
      now + 2,
    ),
  );
  storage.schedule(storage.claimDue(now + 2)!, plan, now + 2);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 2 + 120_000);
});

test("重启保留各任务的最小间隔与已保存计划，不重放错过的周期", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-minimum-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  const body = { ...memo, content: `${memo.content} min_interval(5m)` };
  first.applySnapshot([space], [body], now);
  const comment = {
    ...memo,
    name: "memos/minimum",
    parent: memo.name,
    content: "min_interval(2m)",
    updateTime: "2028-01-31T02:00:00Z",
  };
  first.recordComments(first.getTask(memo.name)!, [comment], now);
  first.schedule(first.claimDue(now)!, { interval: "1s", reason: "调试" }, now);
  assert.equal(first.getTask(memo.name)?.nextCheckAt, now + 120_000);
  first.close();

  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope(scope);
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, now + 120_000);
  assert.equal(restored.claimDue(now + 119_999), undefined);
  const due = restored.claimDue(now + 120_000)!;
  assert.equal(due.name, memo.name);
  restored.schedule(
    due,
    { interval: "7d", reason: "按当前信息重新计划" },
    now + 120_000,
  );
  assert.equal(
    restored.getTask(memo.name)?.nextCheckAt,
    now + 120_000 + 7 * DAY_MS,
  );
});

test("按到期时间依次领取任务；缺来源任务只完成一次澄清", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot(
    [space],
    [
      memo,
      { ...memo, name: "memos/second" },
      { ...memo, name: "memos/no-source", content: "#track 没有来源" },
    ],
    now,
  );
  const clarification = storage.claimDue(now - 1)!;
  assert.equal(clarification.name, "memos/no-source");
  storage.settle(
    clarification,
    {
      observation: "needs_input",
      changed: true,
      summary: "缺少来源",
      notes: "",
      notification: null,
      question: "请补充来源",
      nextCheck: null,
      evidence: [],
    },
    [],
    now - 1,
  );
  assert.equal(storage.getTask("memos/no-source")?.state, "awaiting");
  assert.equal(storage.claimDue(now - 1), undefined);
  const first = storage.claimDue(now)!;
  assert.equal(first.name, memo.name);
  storage.settle(
    first,
    { ...waiting, nextCheck: { interval: "5d", reason: "等候官方" } },
    [],
    now,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 5 * DAY_MS);
  const second = storage.claimDue(now)!;
  assert.equal(second.name, "memos/second");
  storage.schedule(second, { interval: "20d", reason: "还需等待" }, now);
  assert.equal(storage.claimDue(now + DAY_MS), undefined);
  assert.equal(storage.claimDue(now + 5 * DAY_MS)?.name, memo.name);
});

test("模型计划及原因持久化；无效计划不覆盖原计划，已安排的任务不再重复领取", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([space], [memo], now);
  const task = storage.claimDue(now)!;
  assert.throws(
    () => storage.schedule(task, { interval: "无效", reason: "计划" }, now),
    /有效间隔/,
  );
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  storage.schedule(task, { interval: "999d", reason: "  等待正式销售  " }, now);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now + 30 * DAY_MS);
  assert.equal(storage.getTask(memo.name)?.scheduleReason, "等待正式销售");
  assert.equal(storage.claimDue(now + 29 * DAY_MS), undefined);
});

test("旧修订不能提交新计划；无效任务或已完成任务不能安排定期检查", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([space], [memo], now);
  const stale = storage.claimDue(now)!;
  storage.observe({ ...memo, content: "#track https://new.example/" }, now + 1);
  assert.throws(
    () =>
      storage.schedule(stale, { interval: "3d", reason: "旧计划" }, now + 1),
    /修订已失效/,
  );
  const current = storage.claimDue(now + 1)!;
  assert.equal(current.revision, stale.revision + 1);
  storage.settle(
    current,
    {
      observation: "satisfied",
      changed: true,
      summary: "已发售",
      notes: "商品页可购买",
      notification: { title: "开售" },
      question: null,
      nextCheck: null,
      evidence: [{ snapshotId: "s1", quote: "购买" }],
    },
    [
      {
        id: "s1",
        url: "https://new.example/",
        httpStatus: 200,
        fetchedAt: now,
        text: "购买",
      },
    ],
    now + 1,
  );
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  assert.throws(
    () =>
      storage.schedule(
        storage.getTask(memo.name)!,
        { interval: "1d", reason: "再查" },
        now + 2,
      ),
    /只有追踪中的任务/,
  );
  assert.throws(() => storage.assertCurrent("memos/missing", 1), /修订已失效/);
});

test("故障退避独立于模型业务周期，失败不冒充有效观察或重排业务计划", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.applySnapshot([space], [memo], now);
  storage.markFailure(memo.name, now);
  assert.equal(storage.getTask(memo.name)?.state, "tracking");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, now);
  assert.equal(storage.getTask(memo.name)?.failures, 1);
  assert.equal(storage.claimDue(now + 59_999), undefined);
  const retry = storage.claimDue(now + 60_000)!;
  assert.equal(retry.name, memo.name);
  storage.schedule(
    retry,
    { interval: "12d", reason: "有效结果后重新安排" },
    now + 60_000,
  );
  assert.equal(
    storage.getTask(memo.name)?.nextCheckAt,
    now + 60_000 + 12 * DAY_MS,
  );
  storage.markFailure(memo.name, now + 60_000);
  storage.markFailure(memo.name, now + 120_000);
  assert.equal(storage.getTask(memo.name)?.failures, 3);
  assert.ok(
    storage
      .dueDeliveries(now + 120_000)
      .some((delivery) => delivery.content.includes("连续检查失败")),
  );
});
