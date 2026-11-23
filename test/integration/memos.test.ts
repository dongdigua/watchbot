import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MemosClient, isTrackingMemo } from "../../src/memos/client.ts";

function environmentClient() {
  assert.ok(process.env.MEMOS_URL, "集成测试需要 MEMOS_URL 环境变量");
  assert.ok(process.env.MEMOS_API_KEY, "集成测试需要 MEMOS_API_KEY 环境变量");
  return new MemosClient(process.env.MEMOS_URL, process.env.MEMOS_API_KEY);
}

test(
  "真实 Memos 机器人可发现唯一范围并受限列出任务",
  { timeout: 20000 },
  async () => {
    const client = environmentClient();
    const signal = AbortSignal.timeout(15000);
    const scope = await client.discoverScope(signal);
    assert.notEqual(scope.author, scope.robot);
    const tasks = await client.listTasks(scope, signal);
    for (const task of tasks) {
      assert.ok(isTrackingMemo(task, scope), "返回任务必须符合当前授权范围");
      const current = await client.getTask(scope, task.name, signal);
      assert.ok(
        current && isTrackingMemo(current, scope),
        "任务应仍处于有效状态",
      );
      await client.listComments(scope, current, signal);
    }
    console.log(`Memos 契约检查：有效任务 ${tasks.length} 条；未输出正文`);
  },
);

test(
  "真实 Memos 临时样本验证筛选、重读、评论独立权限与删除契约",
  { timeout: 60000 },
  async (t) => {
    const client = environmentClient();
    const signal = AbortSignal.timeout(40000);
    const scope = await client.discoverScope(signal);
    const testScope = { ...scope, author: scope.robot };
    const marker = `[Remind Me Later API 契约测试 ${randomUUID()}]`;
    const names: string[] = [];

    // 写入能力仅存在于集成测试中，不向业务或 Agent 提供任意笔记 CRUD。
    async function request(
      path: string,
      method = "GET",
      body?: Record<string, unknown>,
      requestSignal = signal,
    ): Promise<Record<string, unknown>> {
      const url = new URL(
        `api/${path}`,
        `${process.env.MEMOS_URL!.replace(/\/$/, "")}/`,
      );
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${process.env.MEMOS_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
          signal: requestSignal,
        });
      } catch {
        throw new Error("Memos 测试请求失败（地址及凭据已省略）");
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Memos 测试请求失败（HTTP ${response.status}）`);
      }
      try {
        return (await response.json()) as Record<string, unknown>;
      } catch {
        throw new Error("Memos 测试响应不是有效 JSON");
      }
    }

    async function create(content: string, visibility = "SPACE") {
      const id = `rml-${randomUUID().replaceAll("-", "")}`;
      const name = `memos/${id}`;
      // 在 POST 前登记指定 ID，发送成功但响应丢失时仍能清理。
      names.push(name);
      const memo = await request(`memos?memoId=${id}`, "POST", {
        content: `${marker}\n${content}`,
        space: scope.space,
        visibility,
      });
      assert.ok(memo.name === name, "创建结果必须使用本次指定 ID");
      assert.ok(memo.creator === scope.robot, "测试笔记必须归机器人所有");
      return name;
    }

    t.after(cleanup);
    const valid = await create("等待契约测试 https://example.com/");
    const tagged = await create("#other 任意标签也是任务");
    const privateMemo = await create("私有测试不属于任务", "PRIVATE");
    const listed = new Set(
      (await client.listTasks(testScope, signal)).map((memo) => memo.name),
    );
    assert.ok(listed.has(valid), "无标签笔记必须能被受限列表读取");
    assert.ok(listed.has(tagged), "任意标签不影响任务选择");
    assert.ok(!listed.has(privateMemo), "私有笔记不能成为任务");
    assert.ok(
      !(await client.listTasks(scope, signal)).some((memo) =>
        names.includes(memo.name),
      ),
      "正式作者筛选不得接纳机器人测试笔记",
    );
    const parent = await client.getTask(testScope, valid, signal);
    assert.ok(parent, "逐条重读正向样本");

    const commentId = `rml-${randomUUID().replaceAll("-", "")}`;
    const commentName = `memos/${commentId}`;
    names.push(commentName);
    const comment = await client.createComment(
      testScope,
      parent,
      commentId,
      `${marker}\n测试评论`,
      signal,
    );
    assert.ok(comment.name === commentName, "评论应使用指定 ID");
    assert.equal(
      (
        await client.createComment(
          testScope,
          parent,
          commentId,
          comment.content,
          signal,
        )
      ).name,
      commentName,
      "相同 ID 重试应核对并返回已有评论",
    );
    const storedComment = await request(commentName);
    assert.ok(storedComment.parent === valid, "读取评论应返回原笔记 parent");
    assert.ok(comment.space === scope.space, "评论应属于原笔记 Space");
    assert.ok(comment.visibility === "SPACE", "评论应使用显式 SPACE 可见性");
    assert.ok(comment.creator === scope.robot, "评论应归机器人所有");
    assert.equal(
      await client.getTask(testScope, commentName, signal),
      undefined,
    );
    const comments = await client.listComments(testScope, parent, signal);
    assert.deepEqual(
      comments.map((item) => item.name),
      [commentName],
      "按 parent 筛选只读到一条评论，重试不产生重复",
    );

    for (const visibility of ["PROTECTED", "PUBLIC", "SPACE"]) {
      await request(`${valid}?updateMask=visibility`, "PATCH", {
        visibility,
      });
      const current = await client.getTask(testScope, valid, signal);
      assert.ok(current?.visibility === visibility, "重读应反映原文当前可见性");
      await request(`${commentName}?updateMask=space,visibility`, "PATCH", {
        space: scope.space,
        visibility,
      });
      const updated = await request(commentName);
      assert.ok(
        updated.space === scope.space && updated.visibility === visibility,
        "机器人可以同步自己的评论权限",
      );
    }
    await request(`${valid}?updateMask=state`, "PATCH", {
      state: "ARCHIVED",
    });
    assert.equal(await client.getTask(testScope, valid, signal), undefined);
    assert.ok(
      !(await client.listTasks(testScope, signal)).some(
        (memo) => memo.name === valid,
      ),
      "归档任务应从列表移除",
    );
    async function cleanup() {
      // 仅核对并删除本次随机 ID 且正文带本次标记的机器人笔记。
      for (const name of names.reverse()) {
        const cleanupSignal = AbortSignal.timeout(5000);
        const url = new URL(
          `api/${name}`,
          `${process.env.MEMOS_URL!.replace(/\/$/, "")}/`,
        );
        let response: Response;
        try {
          response = await fetch(url, {
            headers: { Authorization: `Bearer ${process.env.MEMOS_API_KEY}` },
            redirect: "error",
            signal: cleanupSignal,
          });
        } catch {
          throw new Error("Memos 测试清理请求失败，需核对本次临时数据");
        }
        if (response.status === 404) {
          await response.body?.cancel();
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Memos 测试清理读取失败（HTTP ${response.status}）`);
        }
        const memo = (await response.json()) as Record<string, unknown>;
        assert.ok(
          memo.name === name &&
            memo.creator === scope.robot &&
            typeof memo.content === "string" &&
            memo.content.startsWith(marker),
          "拒绝清理非本次创建的测试笔记",
        );
        await request(name, "DELETE", undefined, cleanupSignal);
      }
      console.log("已清理本次 Memos 临时样本");
    }
  },
);
