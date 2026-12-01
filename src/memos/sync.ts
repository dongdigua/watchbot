import type { Storage, Task } from "../storage.ts";
import { MemosError, type MemosClient, type TrackingScope } from "./client.ts";

export type TaskClient = Pick<
  MemosClient,
  "listTasks" | "getTask" | "listComments" | "setCommentPermissions"
>;

/** 完整同步任务集合；只有列表完整成功才会停用缺失任务。 */
export async function syncTasks(
  storage: Storage,
  client: TaskClient,
  scope: TrackingScope,
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  const memos = await client.listTasks(scope, signal);
  signal?.throwIfAborted();
  storage.applySnapshot(memos, now);
}

/**
 * 动作前的完整重读：正文、作者评论、来源与机器人自有评论权限。
 * 浏览、调查和发送都先经过这里，保证只使用刚确认过的授权。
 */
export async function prepareTask(
  storage: Storage,
  client: TaskClient,
  scope: TrackingScope,
  name: string,
  now: number,
  signal?: AbortSignal,
): Promise<Task | undefined> {
  if (!storage.getTask(name)) throw new Error("不能读取未绑定的任务");
  let memo;
  try {
    signal?.throwIfAborted();
    memo = await client.getTask(scope, name, signal);
    signal?.throwIfAborted();
  } catch (error) {
    // 确定性失效停用任务；暂时故障留给调用方重试。
    if (error instanceof MemosError && (error.status === 403 || error.status === 404)) {
      storage.deactivate(name);
      return;
    }
    throw error;
  }
  if (!memo) {
    storage.deactivate(name);
    return;
  }
  storage.observe(memo, now);
  let task = storage.getTask(name)!;
  const comments = await client.listComments(scope, task.memo, signal);
  storage.recordComments(task, comments, now);
  task = storage.getTask(name)!;
  for (const comment of comments) {
    if (comment.creator !== scope.robot) continue;
    if (comment.space === task.memo.space && comment.visibility === task.memo.visibility) continue;
    try {
      await client.setCommentPermissions(
        scope,
        comment,
        task.memo.space,
        task.memo.visibility,
        signal,
      );
    } catch (error) {
      // 单条评论 404 视为已删除，不阻塞其他评论与后续同步。
      if (!(error instanceof MemosError && error.status === 404)) throw error;
    }
  }
  return storage.getTask(name);
}
