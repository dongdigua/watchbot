import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { Storage } from "../src/storage.ts";
import { DAY_MS } from "../src/scheduler.ts";
import type { Memo, TrackingScope } from "../src/memos/client.ts";
import { MemosClient } from "../src/memos/client.ts";
import { deliverPending, GotifyClient, GotifyError } from "../src/delivery.ts";
import type { TrackingResult } from "../src/tracking/result.ts";
import type { PageSnapshot } from "../src/browser/tools.ts";

const space = "spaces/track";
const author = "users/owner";
const scope: TrackingScope = { robot: "users/bot", spaces: [space] };
const memo: Memo = {
  name: "memos/product",
  creator: author,
  space: space,
  content: "#track 等正式发售 https://example.com/product",
  visibility: "SPACE",
  state: "NORMAL",
  tags: ["track"],
  parent: "",
  updateTime: "",
};
const page: PageSnapshot = {
  id: "snapshot",
  url: "https://example.com/product",
  httpStatus: 200,
  fetchedAt: 1000,
  text: "正式发售，现可购买",
};
const waiting: TrackingResult = {
  observation: "uncertain",
  changed: true,
  summary: "仍在等待",
  notes: "官网尚未上架",
  notification: null,
  question: null,
  nextCheck: {
    at: new Date(1000 + 2 * DAY_MS).toISOString(),
    reason: "等待官方更新",
  },
  evidence: [{ snapshotId: page.id, quote: "正式发售" }],
};
const confirmed: TrackingResult = {
  ...waiting,
  observation: "satisfied",
  changed: true,
  summary: "已正式发售",
  notes: "商品页出现现可购买",
  nextCheck: null,
  notification: {
    title: "模型的标题",
  },
};

function database() {
  const storage = new Storage(":memory:");
  storage.bindScope(scope);
  storage.applySnapshot([space], [memo], 1000);
  return storage;
}

test("首次任务没有比较基线，不能跳过调查", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const task = storage.getTask(memo.name)!;
  assert.equal(storage.context(task).previousInput, undefined);
  const run = storage.claimDue(1000)!;
  assert.throws(() => storage.skip(run, 1000), /已处理任务/);
  storage.settle(run, waiting, [page], 1000);
  assert.equal(
    storage.context(storage.getTask(memo.name)!).previousInput?.body,
    memo.content,
  );
});

test("无关改动沿用原定时刻，不产生观察或新评论，已有交付不会丢失", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, waiting, [page], 1000);
  const original = storage.getTask(memo.name)!;
  const pending = storage.dueDeliveries(1000);
  const history = storage.context(original).history;
  const edited = { ...memo, content: `${memo.content} 谢谢` };
  storage.observe(edited, 2000);
  let task = storage.getTask(memo.name)!;
  assert.equal(task.nextCheckAt, original.nextCheckAt);
  assert.equal(task.scheduleReason, original.scheduleReason);
  assert.deepEqual(storage.context(task).previousInput, {
    body: memo.content,
    authorComments: [],
  });
  assert.equal(storage.dueDeliveries(2000).length, 0);
  storage.skip(storage.claimDue(2000)!, 2000);
  task = storage.getTask(memo.name)!;
  assert.equal(task.needsAnalysis, false);
  assert.equal(task.nextCheckAt, original.nextCheckAt);
  assert.deepEqual(storage.context(task).history, history);
  assert.equal(storage.context(task).previousInput?.body, edited.content);
  assert.deepEqual(
    storage.dueDeliveries(2000).map((delivery) => delivery.id),
    pending.map((delivery) => delivery.id),
  );
  assert.ok(
    storage
      .dueDeliveries(2000)
      .every((delivery) => delivery.revision === task.revision),
  );
  const comment = {
    ...memo,
    name: "memos/thanks",
    parent: memo.name,
    content: "感谢",
  };
  storage.recordComments(task, [comment], 3000);
  storage.skip(storage.claimDue(3000)!, 3000);
  task = storage.getTask(memo.name)!;
  assert.equal(task.nextCheckAt, original.nextCheckAt);
  assert.deepEqual(storage.context(task).previousInput?.authorComments, [
    {
      uid: comment.name,
      content: comment.content,
      updateTime: comment.updateTime,
    },
  ]);
  assert.equal(storage.recordComments(task, [comment], 3001), false);
  const changedComment = { ...comment, content: "辛苦了" };
  storage.recordComments(task, [changedComment], 4000);
  assert.equal(
    storage.context(storage.getTask(memo.name)!).previousInput
      ?.authorComments[0].content,
    comment.content,
  );
  storage.skip(storage.claimDue(4000)!, 4000);
  storage.recordComments(storage.getTask(memo.name)!, [], 5000);
  assert.equal(
    storage.context(storage.getTask(memo.name)!).previousInput
      ?.authorComments[0].content,
    changedComment.content,
  );
  storage.skip(storage.claimDue(5000)!, 5000);
  assert.deepEqual(
    storage.context(storage.getTask(memo.name)!).previousInput?.authorComments,
    [],
  );
  assert.equal(storage.claimDue(original.nextCheckAt! - 1), undefined);
  assert.ok(storage.claimDue(original.nextCheckAt!));
});

test("无关改动保持已完成或待补充状态，旧修订不能跳过，新目标仍正常调查", (t) => {
  for (const result of [
    confirmed,
    {
      ...waiting,
      observation: "needs_input" as const,
      question: "等哪款产品？",
      nextCheck: null,
    },
  ]) {
    const storage = database();
    t.after(() => storage.close());
    storage.settle(storage.claimDue(1000)!, result, [page], 1000);
    const original = storage.getTask(memo.name)!;
    storage.observe({ ...memo, content: `${memo.content} 谢谢` }, 2000);
    const stale = storage.claimDue(2000)!;
    const edited = { ...memo, content: `${memo.content} 多谢` };
    storage.observe(edited, 3000);
    assert.throws(() => storage.skip(stale, 3000), /修订已失效/);
    storage.skip(storage.claimDue(3000)!, 3000);
    assert.equal(storage.getTask(memo.name)?.state, original.state);
    assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
    assert.equal(storage.claimDue(100 * DAY_MS), undefined);
    storage.observe({ ...memo, content: `${memo.content} 改为等二代` }, 4000);
    storage.settle(storage.claimDue(4000)!, waiting, [page], 4000, {
      reviewed: true,
      reopened: original.state === "completed",
    });
    assert.equal(storage.getTask(memo.name)?.state, "tracking");
    assert.equal(
      storage.getTask(memo.name)?.cycle,
      original.state === "completed" ? 2 : 1,
    );
  }
});

test("无关改动的比较基线与原计划跨重启保存，跳过不会推迟临近的检查", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const first = new Storage(path);
  first.bindScope(scope);
  first.applySnapshot([space], [memo], 1000);
  first.settle(first.claimDue(1000)!, waiting, [page], 1000);
  const due = first.getTask(memo.name)!.nextCheckAt!;
  const edited = { ...memo, content: `${memo.content} 谢谢` };
  first.observe(edited, due - 1000);
  first.skip(first.claimDue(due - 1000)!, due - 1000);
  first.close();
  const restored = new Storage(path);
  t.after(() => restored.close());
  restored.bindScope(scope);
  restored.applySnapshot([space], [edited], due - 500);
  const task = restored.getTask(memo.name)!;
  assert.equal(task.nextCheckAt, due);
  assert.equal(restored.context(task).previousInput?.body, edited.content);
  assert.equal(restored.claimDue(due - 1), undefined);
  assert.ok(restored.claimDue(due));
});

test("有效观察、证据、完成和双路发送原子保存；无变化不刷评论", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const run = storage.claimDue(1000)!;
  assert.throws(() => storage.settle(run, confirmed, [], 1000), /证据/);
  assert.equal(storage.dueDeliveries(1000).length, 0);
  storage.settle(run, waiting, [page], 1000);
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, 1000 + 2 * DAY_MS);
  assert.equal(storage.getTask(memo.name)?.needsAnalysis, false);
  const acknowledgement = storage.dueDeliveries(1000);
  assert.deepEqual(
    acknowledgement.map((delivery) => delivery.channel),
    ["comment"],
  );
  assert.ok(acknowledgement[0].content.startsWith("仍在等待\n\n下次检查："));
  assert.ok(
    !acknowledgement[0].content.includes("> 正式发售"),
    "常规进展评论不附证据块",
  );
  assert.ok(
    !acknowledgement[0].content.includes("等待官方更新"),
    "常规进展评论不附调度理由",
  );
  storage.finishDelivery(acknowledgement[0].id, "memos/comment");
  const next = storage.claimDue(1000 + 2 * DAY_MS)!;
  storage.settle(
    next,
    {
      ...waiting,
      changed: false,
      summary: "不同措辞但仍无变化",
      evidence: [{ snapshotId: "next", quote: "正式发售" }],
    },
    [{ ...page, id: "next" }],
    1000 + 2 * DAY_MS,
  );
  assert.equal(storage.dueDeliveries(1000 + 2 * DAY_MS).length, 0);
  const final = storage.claimDue(1000 + 4 * DAY_MS)!;
  const escapedPage: PageSnapshot = {
    ...page,
    id: "final",
    text: "2026\\-11\\-30 正式发售，现可购买",
  };
  storage.settle(
    final,
    {
      ...confirmed,
      evidence: [
        { snapshotId: "final", quote: "2026\\-11\\-30 正式发售" },
        { snapshotId: "final", quote: "现可购买" },
      ],
    },
    [escapedPage],
    1000 + 4 * DAY_MS,
  );
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  assert.equal(storage.getTask(memo.name)?.nextCheckAt, null);
  assert.equal(storage.claimDue(1000 + 100 * DAY_MS), undefined);
  const deliveries = storage.dueDeliveries(1000 + 4 * DAY_MS);
  assert.deepEqual(
    deliveries.map((delivery) => delivery.channel),
    ["comment", "gotify"],
  );
  const expectedBody = `${confirmed.summary}\n\n${page.url}\n> 2026-11-30 正式发售\n>\n> 现可购买`;
  assert.equal(
    deliveries[0].content,
    `${confirmed.notification!.title}\n\n${expectedBody}`,
  );
  assert.deepEqual(JSON.parse(deliveries[1].content), {
    title: confirmed.notification!.title,
    body: expectedBody,
  });
  assert.equal(
    storage.context(storage.getTask(memo.name)!).taskState,
    "completed",
  );
});

test("历史上下文仅保留最近 5 条精简备忘，兼容旧库缺少 notes 的记录", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "rml-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const storage = new Storage(path);
  storage.bindScope(scope);
  storage.applySnapshot([space], [memo], 1000);
  for (let index = 0; index < 6; index++) {
    const at = 1000 + index * 2 * DAY_MS;
    storage.settle(
      storage.claimDue(at)!,
      {
        ...waiting,
        changed: false,
        summary: `第 ${index} 轮摘要`,
        notes: index === 1 ? "" : `第 ${index} 轮备忘`,
      },
      [page],
      at,
    );
  }
  const history = storage.context(storage.getTask(memo.name)!).history!;
  assert.equal(history.length, 5);
  assert.deepEqual(
    history.map((entry) => entry.notes),
    ["第 1 轮摘要", "第 2 轮备忘", "第 3 轮备忘", "第 4 轮备忘", "第 5 轮备忘"],
  );
  assert.equal(history[0].observation, "uncertain");
  assert.equal(history[0].checkedAt, new Date(1000 + 2 * DAY_MS).toISOString());
  storage.close();
});

test("完成后的措辞更新或追问不重复通知；reopen 递增 cycle 可通知新事件", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, confirmed, [page], 1000);
  for (const delivery of storage.dueDeliveries(1000))
    storage.finishDelivery(delivery.id, "remote");
  storage.observe({ ...memo, content: `${memo.content} 谢谢` }, 2000);
  const revised = storage.claimDue(2000)!;
  assert.ok(revised);
  storage.settle(
    revised,
    {
      ...confirmed,
      evidence: [{ snapshotId: "second", quote: "现可购买" }],
    },
    [{ ...page, id: "second" }],
    2000,
  );
  assert.equal(storage.dueDeliveries(2000).length, 0);
  const question = {
    ...memo,
    name: "memos/ask",
    parent: memo.name,
    content: "在哪看到的？",
  };
  storage.recordComments(storage.getTask(memo.name)!, [question], 2500);
  storage.skip(storage.claimDue(2500)!, 2500, "在官网商品页看到的。");
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  assert.equal(storage.getTask(memo.name)?.cycle, 1);
  const replyDeliveries = storage.dueDeliveries(2500);
  assert.deepEqual(
    replyDeliveries.map((delivery) => ({
      channel: delivery.channel,
      content: delivery.content,
    })),
    [{ channel: "comment", content: "在官网商品页看到的。" }],
  );
  storage.finishDelivery(replyDeliveries[0].id, "remote-reply");
  storage.observe({ ...memo, content: `${memo.content} 这次等新品二代` }, 3000);
  storage.settle(
    storage.claimDue(3000)!,
    {
      ...confirmed,
      evidence: [{ snapshotId: "third", quote: "现可购买" }],
    },
    [{ ...page, id: "third" }],
    3000,
    { reviewed: true, reopened: true },
  );
  assert.equal(storage.getTask(memo.name)?.cycle, 2);
  assert.equal(
    storage
      .dueDeliveries(3000)
      .filter((delivery) => delivery.channel === "gotify").length,
    1,
  );
});

test("正文修订撤销未发送交付与旧运行；可见性变化只同步受众不丢交付", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, waiting, [page], 1000);
  const run = storage.claimDue(1000 + 2 * DAY_MS)!;
  // 仅可见性变化：修订不变，待发送评论保留。
  storage.observe({ ...memo, visibility: "PUBLIC" }, 3000);
  assert.equal(storage.getTask(memo.name)?.revision, run.revision);
  assert.equal(storage.getTask(memo.name)?.memo.visibility, "PUBLIC");
  assert.equal(storage.dueDeliveries(3000).length, 1);
  // 正文修订：撤销旧运行与待发送交付。
  storage.observe({ ...memo, content: `${memo.content} 修订` }, 4000);
  assert.equal(storage.dueDeliveries(4000).length, 0);
  assert.throws(
    () => storage.settle(run, confirmed, [page], 4000),
    /修订已失效/,
  );
});

test("已完成任务仅可见性变化不丢失待发送 Gotify", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, confirmed, [page], 1000);
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  const before = storage
    .dueDeliveries(1000)
    .filter((delivery) => delivery.channel === "gotify");
  assert.equal(before.length, 1);
  storage.observe({ ...memo, visibility: "PROTECTED" }, 2000);
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  const after = storage
    .dueDeliveries(2000)
    .filter((delivery) => delivery.channel === "gotify");
  assert.equal(after.length, 1);
  assert.equal(after[0].id, before[0].id);
});

test("缺来源会被领取并进入待补充；作者留言按 UID、内容去重，机器人不自触发", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.observe({ ...memo, content: "#track 关注一下" }, 1000);
  const run = storage.claimDue(1000)!;
  const needsInput: TrackingResult = {
    ...waiting,
    observation: "needs_input",
    question: "请提供来源与完成条件",
    nextCheck: null,
    evidence: [],
  };
  storage.settle(run, needsInput, [], 1000);
  assert.equal(storage.getTask(memo.name)?.state, "awaiting");
  assert.deepEqual(
    storage.dueDeliveries(1000).map((delivery) => delivery.channel),
    ["comment"],
  );
  assert.equal(storage.claimDue(1001), undefined);
  const user: Memo = {
    ...memo,
    name: "memos/user-comment",
    parent: memo.name,
    content: "请问进度",
  };
  const bot: Memo = {
    ...user,
    name: "memos/bot-comment",
    creator: scope.robot,
  };
  const stranger: Memo = {
    ...user,
    name: "memos/stranger",
    creator: "users/other",
  };
  assert.equal(
    storage.recordComments(storage.getTask(memo.name)!, [bot, stranger], 2000),
    false,
  );
  assert.equal(
    storage.recordComments(
      storage.getTask(memo.name)!,
      [user, bot, stranger],
      2000,
    ),
    true,
  );
  const revision = storage.getTask(memo.name)!.revision;
  assert.equal(
    storage.recordComments(
      storage.getTask(memo.name)!,
      [user, bot, stranger],
      3000,
    ),
    false,
  );
  assert.equal(storage.getTask(memo.name)!.revision, revision);
  assert.equal(
    storage
      .context(storage.getTask(memo.name)!)
      .comments?.filter((comment) => comment.creator === author).length,
    1,
  );
  assert.ok(storage.claimDue(3000));
});

test("作者评论可独立补充来源；重读保留授权，编辑和删除立即撤权并作废旧结果", (t) => {
  const storage = database();
  t.after(() => storage.close());
  const body = { ...memo, content: "等正式发售" };
  storage.observe(body, 1000);
  const comment = {
    ...memo,
    name: "memos/source",
    parent: memo.name,
    content: "来源：https://comment.example/product",
  };
  storage.recordComments(storage.getTask(memo.name)!, [comment], 2000);
  let task = storage.getTask(memo.name)!;
  assert.deepEqual(task.urls, ["https://comment.example/product"]);
  assert.deepEqual(task.hostnames, ["comment.example"]);
  assert.equal(storage.observe(body, 2001), false);
  assert.equal(storage.getTask(memo.name)!.revision, task.revision);
  assert.deepEqual(storage.getTask(memo.name)!.hostnames, task.hostnames);
  const oldRun = storage.claimDue(2001)!;
  storage.recordComments(
    task,
    [{ ...comment, content: "改用 https://replacement.example/" }],
    3000,
  );
  task = storage.getTask(memo.name)!;
  assert.deepEqual(task.hostnames, ["replacement.example"]);
  assert.throws(
    () => storage.settle(oldRun, waiting, [page], 3000),
    /修订已失效/,
  );
  storage.settle(
    storage.claimDue(3000)!,
    { ...waiting, evidence: [] },
    [],
    3000,
  );
  assert.ok(storage.dueDeliveries(3000).length);
  storage.recordComments(storage.getTask(memo.name)!, [], 4000);
  task = storage.getTask(memo.name)!;
  assert.deepEqual(task.urls, []);
  assert.deepEqual(task.hostnames, []);
  assert.equal(storage.dueDeliveries(4000).length, 0);
  assert.equal(task.needsAnalysis, true);
  assert.ok(storage.claimDue(4000));
});

test("作者评论可为已完成任务重新开启追踪，处理后递增 cycle 且不重放评论", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, confirmed, [page], 1000);
  const comment = {
    ...memo,
    name: "memos/new-goal",
    parent: memo.name,
    content: "改为等二代正式发售 https://second.example/product",
  };
  storage.recordComments(storage.getTask(memo.name)!, [comment], 2000);
  let task = storage.getTask(memo.name)!;
  assert.equal(task.memo.content, memo.content);
  assert.equal(storage.context(task).needsAnalysis, true);
  assert.equal(storage.dueDeliveries(2000).length, 0);
  storage.settle(
    storage.claimDue(2000)!,
    { ...waiting, evidence: [] },
    [],
    2000,
    {
      reviewed: true,
      reopened: true,
    },
  );
  task = storage.getTask(memo.name)!;
  assert.equal(task.state, "tracking");
  assert.equal(task.cycle, 2);
  assert.equal(storage.context(task).needsAnalysis, false);
  assert.equal(storage.recordComments(task, [comment], 3000), false);
  assert.equal(storage.observe(memo, 3000), false);
  assert.deepEqual(storage.getTask(memo.name)!.hostnames, [
    "example.com",
    "second.example",
  ]);
});

test("评论失败不阻塞 Gotify，重试不重新调查；标题来自模型，正文复用结论和证据", async (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, confirmed, [page], 1000);
  let commentAttempts = 0;
  const sent: { title: string; body: string }[] = [];
  const logs: string[] = [];
  await deliverPending(
    storage,
    {
      taskLink: () => "https://memos.example/memos/product",
      createComment: async () => {
        commentAttempts++;
        throw new Error("offline");
      },
    },
    {
      send: async (title, body) => {
        sent.push({ title, body });
        return "42";
      },
    },
    scope,
    async () => storage.getTask(memo.name),
    new AbortController().signal,
    (event) => logs.push(event),
  );
  assert.equal(commentAttempts, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, confirmed.notification!.title);
  assert.ok(sent[0].body.startsWith(`${confirmed.summary}\n\n${page.url}`));
  assert.ok(sent[0].body.includes(`> ${confirmed.evidence[0].quote}`));
  assert.ok(sent[0].body.endsWith("任务：https://memos.example/memos/product"));
  assert.equal(storage.getTask(memo.name)?.state, "completed");
  assert.deepEqual(logs, ["delivery_retry", "delivered"]);
  assert.equal(storage.dueDeliveries(Date.now() + 120_000).length, 1);
  assert.equal(storage.claimDue(Date.now() + 100 * DAY_MS), undefined);
});

test("撤销后重新验证的交付使用新评论 ID；新正文不继承旧修订故障退避", (t) => {
  const storage = database();
  t.after(() => storage.close());
  storage.settle(storage.claimDue(1000)!, confirmed, [page], 1000);
  const oldIds = new Set(
    storage.dueDeliveries(1000).map((delivery) => delivery.id),
  );
  storage.observe({ ...memo, content: `${memo.content} 谢谢` }, 2000);
  assert.equal(storage.dueDeliveries(2000).length, 0);
  storage.settle(
    storage.claimDue(2000)!,
    {
      ...confirmed,
      evidence: [{ snapshotId: "revalidated", quote: "现可购买" }],
    },
    [{ ...page, id: "revalidated" }],
    2000,
  );
  const renewed = storage.dueDeliveries(2000);
  assert.equal(renewed.length, 2);
  assert.ok(renewed.every((delivery) => !oldIds.has(delivery.id)));
  storage.observe({ ...memo, content: `${memo.content} 改为新品` }, 3000);
  for (let index = 0; index < 3; index++)
    storage.markFailure(memo.name, 3000 + index * 1000);
  assert.equal(storage.getTask(memo.name)?.failures, 3);
  storage.observe({ ...memo, content: `${memo.content} 再修订` }, 6000);
  assert.equal(storage.getTask(memo.name)?.failures, 0);
});

test("真实 HTTP 契约：评论指定 ID、409 核对、仅维护自有评论；Gotify JSON 标题正文与密钥隔离", async (t) => {
  const id = `rml-${"a".repeat(32)}`;
  let comment: Memo = {
    ...memo,
    name: `memos/${id}`,
    creator: scope.robot,
    content: "机器人结论",
    parent: memo.name,
  };
  let posted = 0;
  let gotifyBody: unknown;
  let gotifyStatus = 200;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://fixture.test");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length
      ? JSON.parse(Buffer.concat(chunks).toString())
      : undefined;
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/message") {
      assert.equal(req.headers["x-gotify-key"], "gotify-secret");
      assert.equal(req.headers.authorization, undefined);
      gotifyBody = body;
      res.statusCode = gotifyStatus;
      res.end(
        JSON.stringify(
          gotifyStatus === 200
            ? { id: 123 }
            : { error: `gotify-secret ${base}` },
        ),
      );
    } else {
      assert.equal(req.headers.authorization, "Bearer memos-secret");
      if (req.method === "POST") {
        assert.equal(url.pathname, "/api/memos");
        assert.equal(url.searchParams.get("memoId"), id);
        assert.deepEqual(body, {
          content: comment.content,
          space: memo.space,
          visibility: memo.visibility,
          parent: memo.name,
        });
        posted++;
        res.statusCode = posted === 1 ? 200 : 409;
        res.end(JSON.stringify({ ...comment, parent: undefined }));
      } else if (req.method === "PATCH") {
        assert.equal(url.searchParams.get("updateMask"), "space,visibility");
        comment = { ...comment, ...body };
        res.end(JSON.stringify(comment));
      } else if (url.pathname === "/api/memos") {
        assert.equal(
          url.searchParams.get("filter"),
          'parent == "memos/product"',
        );
        res.end(JSON.stringify({ memos: [comment] }));
      } else res.end(JSON.stringify(comment));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const memos = new MemosClient(base, "memos-secret");
  const gotify = new GotifyClient(base, "gotify-secret");
  assert.equal(
    (await memos.createComment(scope, memo, id, comment.content)).parent,
    memo.name,
  );
  assert.equal(
    (await memos.createComment(scope, memo, id, comment.content)).name,
    comment.name,
  );
  assert.equal((await memos.listComments(scope, memo)).length, 1);
  for (const visibility of ["SPACE", "PROTECTED", "PUBLIC"]) {
    assert.equal(
      (await memos.setCommentPermissions(scope, comment, space, visibility))
        .visibility,
      visibility,
    );
  }
  await assert.rejects(
    memos.setCommentPermissions(scope, comment, space, "PRIVATE"),
    /自有评论/,
  );
  await assert.rejects(
    memos.setCommentPermissions(
      scope,
      { ...comment, creator: author },
      space,
      "PUBLIC",
    ),
    /自有评论/,
  );
  assert.equal(await gotify.send("模型标题", "模型正文"), "123");
  assert.deepEqual(gotifyBody, {
    title: "模型标题",
    message: "模型正文",
    priority: 5,
  });
  gotifyStatus = 403;
  await assert.rejects(
    gotify.send("模型标题", "模型正文"),
    (error: unknown) => {
      assert.ok(error instanceof GotifyError);
      assert.equal(error.status, 403);
      assert.ok(
        !String(error).includes(base) &&
          !String(error).includes("gotify-secret"),
      );
      assert.equal(error.cause, undefined);
      return true;
    },
  );
});

test("启动失败记录阶段和原因，不记录配置值或上游响应正文", async (t) => {
  let status = 401;
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.statusCode = status;
    res.end(
      JSON.stringify(
        status !== 200
          ? { error: "memos-secret upstream-secret" }
          : req.url?.startsWith("/api/auth/me")
            ? { user: { name: "users/bot", role: "USER", state: "NORMAL" } }
            : { spaces: [] },
      ),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env = {
    PATH: process.env.PATH,
    OPENAI_BASE_URL: "https://model.invalid",
    OPENAI_MODEL: "test-model",
    OPENAI_REASONING_LEVEL: "low",
    OPENAI_API_KEY: "model-secret",
    MEMOS_URL: base,
    MEMOS_API_KEY: "memos-secret",
    GOTIFY_URL: "https://gotify.invalid",
    GOTIFY_API_KEY: "gotify-secret",
  };
  const cases = [
    {
      stage: "model_config",
      env: { OPENAI_API_KEY: "" },
      reason: /OPENAI_API_KEY/,
    },
    {
      stage: "memos_config",
      env: { MEMOS_URL: "https://user:memos-secret@memos.invalid" },
      reason: /Memos 连接配置无效/,
    },
    {
      stage: "gotify_config",
      env: { GOTIFY_API_KEY: "" },
      reason: /Gotify 连接配置无效/,
    },
    {
      stage: "browser_config",
      env: { LIGHTPANDA_MCP_URL: "invalid-browser-secret" },
      reason: /Invalid URL/,
    },
    { stage: "storage", env: {}, reason: /EEXIST/ },
    { stage: "memos_scope", env: {}, reason: /HTTP 401/ },
    {
      stage: "memos_scope",
      env: {},
      status: 200,
      reason: /没有以 Space User 身份加入任何 Space/,
    },
  ];
  for (const scenario of cases) {
    const directory = mkdtempSync(join(tmpdir(), "rml-startup-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    if (scenario.stage === "storage")
      writeFileSync(join(directory, "data"), "not a directory");
    status = scenario.status ?? 401;
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        [new URL("../src/main.js", import.meta.url).pathname],
        {
          cwd: directory,
          env: { ...env, ...scenario.env },
          timeout: 10_000,
        },
      ),
      (error: unknown) => {
        const failure = error as Error & {
          code: number;
          stdout: string;
          stderr: string;
        };
        assert.equal(failure.code, 1);
        assert.match(failure.stdout, /^\S+ startup_failed /);
        assert.ok(failure.stdout.includes(`stage="${scenario.stage}"`));
        assert.match(failure.stdout, scenario.reason);
        const output = failure.stdout + failure.stderr;
        for (const secret of [
          base,
          "model.invalid",
          "gotify.invalid",
          "memos.invalid",
          "memos-secret",
          "model-secret",
          "gotify-secret",
          "upstream-secret",
          "invalid-browser-secret",
        ])
          assert.ok(!output.includes(secret), `日志泄露 ${secret}`);
        return true;
      },
    );
  }
});

test(
  "同步失败保留评论权限并复用调查退避；仅按已确认有效笔记的实际差异同步权限",
  { timeout: 30_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "rml-sync-retry-"));
    const tasks = [0, 1, 2].map((index) => ({
      ...memo,
      name: `memos/task-${index}`,
    }));
    const comments = tasks.flatMap((task, index) =>
      [0, 1].map((number) => ({
        ...task,
        name: `memos/bot-${index}-${number}`,
        parent: task.name,
        creator: scope.robot,
        content: "旧结论",
        visibility: index === 2 && number === 1 ? "PRIVATE" : task.visibility,
      })),
    );
    const storage = new Storage(join(directory, "data/tracker.sqlite"));
    storage.bindScope(scope);
    storage.applySnapshot([space], tasks, 1000);
    for (const current of tasks) {
      const claimed = storage.claimDue(1000)!;
      assert.equal(claimed.name, current.name);
      storage.settle(claimed, waiting, [page], 1000);
    }
    for (const delivery of storage.dueDeliveries(1000))
      storage.finishDelivery(delivery.id, "remote");
    storage.close();

    let syncStatus = 503;
    let patchStatus = 503;
    let memoStatus = 200;
    let commentsStatus = 200;
    let lists = 0;
    let patches = 0;
    const deletedTasks = new Set<string>();
    const missingComments = new Set<string>();
    const patchNames: string[] = [];
    const originalVisibilities = comments.map((comment) => comment.visibility);
    const server = createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      const url = new URL(req.url!, "http://fixture.test");
      const path = url.pathname;
      let body: unknown;
      if (req.method === "PATCH") {
        patches++;
        const name = path.slice(5);
        patchNames.push(name);
        res.statusCode = missingComments.has(name) ? 404 : patchStatus;
        if (res.statusCode === 200) {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          const update = JSON.parse(Buffer.concat(chunks).toString());
          const comment = comments.find((item) => item.name === path.slice(5))!;
          Object.assign(comment, update);
          body = comment;
        }
      } else if (path === "/api/auth/me")
        body = { user: { name: scope.robot, role: "USER", state: "NORMAL" } };
      else if (path === "/api/spaces")
        body = { spaces: [{ name: space, currentUserRole: "USER" }] };
      else if (path.endsWith("/members"))
        body = {
          spaceMembers: [scope.robot, author].map((user) => ({
            user,
            role: "USER",
          })),
        };
      else if (path === "/api/memos") {
        const filter = url.searchParams.get("filter") ?? "";
        if (filter.startsWith("parent == ")) {
          const parent = JSON.parse(filter.slice("parent == ".length));
          res.statusCode = commentsStatus;
          body = {
            memos: comments.filter(
              (item) =>
                item.parent === parent && !missingComments.has(item.name),
            ),
          };
        } else {
          lists++;
          res.statusCode = syncStatus;
          body = {
            memos: tasks.filter((task) => !deletedTasks.has(task.name)),
          };
        }
      } else {
        if (path === `/api/${tasks[0].name}`) res.statusCode = memoStatus;
        body = tasks.find((item) => `/api/${item.name}` === path);
      }
      res.end(
        JSON.stringify(
          res.statusCode === 200
            ? body
            : { error: "memos-secret upstream-secret" },
        ),
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const preload = join(directory, "clock.mjs");
    writeFileSync(
      preload,
      `import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
process.on('message', (milliseconds) => {
  mock.timers.tick(milliseconds);
  setImmediate(() => process.send(String(Date.now())));
});`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        new URL("../src/main.js", import.meta.url).pathname,
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          OPENAI_BASE_URL: "https://model.invalid",
          OPENAI_MODEL: "test-model",
          OPENAI_REASONING_LEVEL: "low",
          OPENAI_API_KEY: "model-secret",
          MEMOS_URL: base,
          MEMOS_API_KEY: "memos-secret",
          GOTIFY_URL: "https://gotify.invalid",
          GOTIFY_API_KEY: "gotify-secret",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    const exited = once(child, "exit");
    assert.ok(child.stdout && child.stderr);
    const lines = createInterface({ input: child.stdout });
    const output: string[] = [];
    lines.on("line", (line) => output.push(line));
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    t.after(async () => {
      child.kill("SIGTERM");
      if (child.connected) child.disconnect();
      await exited;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    });
    async function logLine(event: string): Promise<string> {
      for (;;) {
        const line = output.find((item) => item.includes(` ${event}`));
        if (line) {
          output.splice(output.indexOf(line), 1);
          return line;
        }
        await once(lines, "line");
      }
    }
    async function advance(milliseconds: number): Promise<void> {
      const advanced = once(child, "message");
      child.send(milliseconds);
      await advanced;
    }
    const first = await logLine("sync_retry");
    await logLine("started");
    assert.match(first, /failures=1 retryInMs=60000 httpStatus=503/);
    assert.match(first, /error="Memos 请求失败（HTTP 503）"/);
    assert.match(first, /request="GET api\/memos"/);
    assert.equal(patches, 0);
    for (const [index, delay] of [
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000,
    ].entries()) {
      const before = lists;
      await advance(delay - 60_000);
      assert.equal(lists, before, "退避到期前不能重试同步");
      await advance(60_000);
      const line = await logLine("sync_retry");
      const nextDelay = Math.min(delay * 2, 3_600_000);
      assert.ok(line.includes(`failures=${index + 2} retryInMs=${nextDelay}`));
      assert.equal(lists, before + 1);
      assert.equal(patches, 0, "列表失败不得修改任何已有评论权限");
      assert.deepEqual(
        comments.map((comment) => comment.visibility),
        originalVisibilities,
      );
    }

    // 成功重读后仅修复旧版本误设为 PRIVATE 的评论，其余评论无需 PATCH。
    syncStatus = 200;
    patchStatus = 200;
    await advance(3_600_000);
    await logLine("synced");
    assert.deepEqual(patchNames, [comments[5].name]);
    assert.ok(
      comments.every((comment) => comment.visibility === memo.visibility),
    );
    await advance(3_600_000);
    await logLine("synced");
    assert.equal(patches, 1, "没有权限差异时不发送 PATCH");

    syncStatus = 503;
    await advance(3_600_000);
    assert.match(await logLine("sync_retry"), /failures=1 retryInMs=60000/);
    await advance(60_000);
    assert.match(await logLine("sync_retry"), /failures=2 retryInMs=120000/);
    assert.equal(patches, 1);

    // 即使笔记可见性已变更，重读或评论列表失败时也不得用缓存改权限。
    syncStatus = 200;
    tasks[0].visibility = "PUBLIC";
    commentsStatus = 503;
    await advance(120_000);
    assert.match(await logLine("sync_retry"), /failures=3 retryInMs=240000/);
    assert.equal(patches, 1);
    commentsStatus = 200;
    memoStatus = 503;
    await advance(240_000);
    assert.match(await logLine("sync_retry"), /failures=4 retryInMs=480000/);
    assert.equal(patches, 1);

    for (const status of [403, 404]) {
      memoStatus = status;
      await advance(status === 403 ? 480_000 : 3_600_000);
      assert.match(await logLine("synced"), /tasks=2/);
      assert.equal(patches, 1, `${status} 停用任务不应修改评论权限`);
    }
    memoStatus = 200;
    deletedTasks.add(tasks[0].name);
    await advance(3_600_000);
    assert.match(await logLine("synced"), /tasks=2/);
    assert.equal(patches, 1, "列表中消失的任务不再维护评论权限");
    assert.equal(comments[0].visibility, "SPACE");
    assert.equal(comments[1].visibility, "SPACE");

    // 有效任务的真实权限变化触发同步；PATCH 失败后不追加其他权限请求。
    tasks[1].visibility = "PUBLIC";
    tasks[2].visibility = "PROTECTED";
    patchStatus = 503;
    await advance(3_600_000);
    assert.match(
      await logLine("sync_retry"),
      /failures=1 retryInMs=60000 httpStatus=503/,
    );
    assert.equal(patches, 2);
    patchStatus = 200;
    await advance(60_000);
    await logLine("synced");
    assert.ok(
      comments.slice(2, 4).every((comment) => comment.visibility === "PUBLIC"),
    );
    assert.ok(
      comments.slice(4).every((comment) => comment.visibility === "PROTECTED"),
    );
    const aligned = patches;
    await advance(3_600_000);
    await logLine("synced");
    assert.equal(patches, aligned);

    // 已删除的评论不再出现在列表中，因此不再尝试改权限，也不阻塞其他评论。
    missingComments.add(comments[2].name);
    tasks[1].visibility = "PROTECTED";
    await advance(3_600_000);
    await logLine("synced");
    assert.deepEqual(patchNames.slice(aligned), [comments[3].name]);
    assert.equal(comments[3].visibility, "PROTECTED");
    const afterDeletion = patches;
    await advance(3_600_000);
    await logLine("synced");
    assert.equal(patches, afterDeletion);

    // 403 不等于评论已删除，恢复后仍需同步该评论。
    tasks[2].visibility = "SPACE";
    patchStatus = 403;
    await advance(3_600_000);
    assert.match(await logLine("sync_retry"), /httpStatus=403/);
    assert.equal(patches, afterDeletion + 1);
    patchStatus = 200;
    await advance(60_000);
    await logLine("synced");
    assert.ok(
      comments.slice(4).every((comment) => comment.visibility === "SPACE"),
    );
    // 正文仍可读而评论接口返回 404 时，同步与调查日志均保留实际失败请求。
    deletedTasks.delete(tasks[0].name);
    tasks[1].content += " 补充说明";
    commentsStatus = 404;
    await advance(3_600_000);
    const commentFailure = await logLine("sync_retry");
    assert.match(commentFailure, /httpStatus=404/);
    assert.match(commentFailure, /request="GET api\/memos"/);
    await advance(60_000);
    const cancellation = await logLine("investigation_retry");
    assert.match(cancellation, /httpStatus=404/);
    assert.match(cancellation, /request="GET api\/memos"/);
    assert.match(cancellation, /error="Memos 请求失败（HTTP 404）"/);

    const logs = [first, commentFailure, cancellation, ...output, stderr].join(
      "\n",
    );
    for (const secret of [
      base,
      "memos-secret",
      "upstream-secret",
      "model-secret",
      "gotify-secret",
    ])
      assert.ok(!logs.includes(secret), `日志泄露 ${secret}`);
  },
);

test("测试开关仅放宽来源，不改变默认间隔；手动设置的短周期跨模式保留", async (t) => {
  const runtime = new URL("../src/browser/policy.js", import.meta.url).href;
  const scheduler = new URL("../src/scheduler.js", import.meta.url).href;
  const script = `import assert from 'node:assert/strict'; process.argv.push('--test-mode');
    const {extractSources,assertAllowedUrl}=await import(${JSON.stringify(runtime)});
    const {nextCheckAt}=await import(${JSON.stringify(scheduler)});
    assert.equal(nextCheckAt({at:new Date(1000).toISOString(),reason:'test'},1000),1000+12*60*60*1000);
    const sources=extractSources('http://127.0.0.1:9876/test');
    assert.deepEqual(sources.hostnames,['127.0.0.1']);
    assert.ok(assertAllowedUrl(sources.urls[0],new Set(sources.hostnames)));
    assert.throws(()=>assertAllowedUrl('http://127.0.0.2:9876/test',new Set(sources.hostnames)));
    assert.equal(extractSources('http://user:secret@127.0.0.1/test').urls.length,0);`;
  await promisify(execFile)(
    process.execPath,
    ["--input-type=module", "-e", script],
    {
      env: { PATH: process.env.PATH },
    },
  );
  const directory = mkdtempSync(join(tmpdir(), "rml-test-mode-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "tracker.sqlite");
  const temporaryMemo = {
    ...memo,
    content: "#track http://127.0.0.1:9876/test min_interval(10m)",
  };
  const storageUrl = new URL("../src/storage.js", import.meta.url).href;
  await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    process.argv.push('--test-mode');
    const {Storage}=await import(${JSON.stringify(storageUrl)});
    const storage=new Storage(${JSON.stringify(path)});
    storage.bindScope(${JSON.stringify(scope)});
    storage.applySnapshot([${JSON.stringify(space)}], [${JSON.stringify(temporaryMemo)}],1000);
    storage.schedule(storage.claimDue(1000),{at:new Date(1000).toISOString(),reason:'联调'},1000);
    storage.close();
  `,
    ],
    { env: { PATH: process.env.PATH } },
  );
  const restored = new Storage(path);
  t.after(() => restored.close());
  assert.equal(restored.getTask(memo.name)?.nextCheckAt, 1000 + 600_000);
  restored.applySnapshot([space], [temporaryMemo], 2000);
  assert.deepEqual(restored.getTask(memo.name)?.urls, []);
  assert.equal(restored.getTask(memo.name)?.revision, 2);
  assert.equal(restored.getTask(memo.name)?.state, "awaiting");
});

test(
  "一个 Space 列表失败不阻塞其他 Space：健康 Space 照常同步，故障 Space 任务不被停用",
  { timeout: 30_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "rml-space-isolation-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const broken = "spaces/broken";
    const healthy: Memo = { ...memo, name: "memos/healthy" };
    const stranded: Memo = { ...memo, name: "memos/stranded", space: broken };
    const seeded = new Storage(join(directory, "data/tracker.sqlite"));
    seeded.bindScope({ robot: scope.robot, spaces: [space, broken] });
    seeded.applySnapshot([space, broken], [healthy, stranded], 1000);
    for (const task of seeded.listTasks())
      seeded.schedule(
        task,
        { at: new Date(1000 + 30 * DAY_MS).toISOString(), reason: "等待同步" },
        1000,
      );
    seeded.close();

    let brokenLists = 0;
    const server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      const url = new URL(req.url!, "http://fixture.test");
      let body: unknown = {};
      if (url.pathname === "/api/auth/me")
        body = { user: { name: scope.robot, role: "USER", state: "NORMAL" } };
      else if (url.pathname === "/api/spaces")
        body = {
          spaces: [
            { name: space, currentUserRole: "USER" },
            { name: broken, currentUserRole: "USER" },
          ],
        };
      else if (url.pathname === "/api/memos") {
        const filter = url.searchParams.get("filter") ?? "";
        if (filter.startsWith("parent == ")) body = { memos: [] };
        else if (filter.includes(broken)) {
          brokenLists++;
          res.statusCode = 503;
          body = { error: "memos-secret upstream-secret" };
        } else body = { memos: [healthy] };
      } else if (url.pathname === `/api/${healthy.name}`) body = healthy;
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const preload = join(directory, "clock.mjs");
    writeFileSync(
      preload,
      `import { mock } from 'node:test';
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });`,
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        preload,
        new URL("../src/main.js", import.meta.url).pathname,
      ],
      {
        cwd: directory,
        env: {
          PATH: process.env.PATH,
          OPENAI_BASE_URL: "https://model.invalid",
          OPENAI_MODEL: "test-model",
          OPENAI_REASONING_LEVEL: "low",
          OPENAI_API_KEY: "model-secret",
          MEMOS_URL: base,
          MEMOS_API_KEY: "memos-secret",
          GOTIFY_URL: "https://gotify.invalid",
          GOTIFY_API_KEY: "gotify-secret",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    t.after(async () => {
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const output: string[] = [];
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => output.push(line));
    async function logLine(event: string): Promise<string> {
      for (;;) {
        const line = output.find((item) => item.includes(` ${event} `));
        if (line) return line;
        await once(lines, "line");
      }
    }

    assert.match(await logLine("synced"), /spaces=1/);
    const retry = await logLine("sync_retry");
    assert.ok(retry.includes(`space="${broken}"`), retry);
    assert.ok(
      !retry.includes("failures="),
      `部分失败不应触发整轮退避：${retry}`,
    );
    assert.ok(
      !retry.includes("memos-secret"),
      "重试日志不得泄露密钥或响应正文",
    );
    assert.equal(brokenLists, 1, "故障 Space 由整点同步重试，不逐秒重打");

    child.kill("SIGTERM");
    await once(child, "exit");
    const storage = new Storage(join(directory, "data/tracker.sqlite"));
    t.after(() => storage.close());
    assert.equal(
      storage.getTask(stranded.name)?.state,
      "tracking",
      "故障 Space 的任务不能被当作删除",
    );
    assert.equal(storage.getTask(healthy.name)?.state, "tracking");
  },
);
