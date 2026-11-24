import { Storage, type Task } from "../storage.ts";
import { MemosClient, MemosError, type TrackingScope } from "./client.ts";

type TaskClient = Pick<
  MemosClient,
  "listTasks" | "getTask" | "listComments" | "setCommentPermissions"
>;

// 所有远端读取和本地记录按同一队列串行，防止迟到响应覆盖较新修订。
export class MemosSync {
  #storage: Storage;
  #client: TaskClient;
  #scope: TrackingScope;
  #queue: Promise<unknown> = Promise.resolve();
  #active = new Map<string, Set<AbortController>>();

  constructor(storage: Storage, client: TaskClient, scope: TrackingScope) {
    storage.bindScope(scope);
    this.#storage = storage;
    this.#client = client;
    this.#scope = { ...scope };
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.#queue.then(operation);
    this.#queue = pending.catch(() => {});
    return pending;
  }

  #cancel(name: string): void {
    for (const controller of this.#active.get(name) ?? [])
      controller.abort(new Error("任务授权未确认、已撤销或修订已失效"));
  }

  cancelAll(): void {
    for (const name of this.#active.keys()) this.#cancel(name);
  }

  suspend(name: string): void {
    this.#storage.suspend(name);
    this.#cancel(name);
  }

  async #permissions(task: Task, signal?: AbortSignal): Promise<void> {
    for (const comment of this.#storage.ownComments(task.name)) {
      if (comment.visibility === task.memo.visibility && comment.space === task.memo.space)
        continue;
      try {
        this.#storage.rememberOwnComment(
          task.name,
          await this.#client.setCommentPermissions(
            this.#scope,
            comment,
            task.memo.space,
            task.memo.visibility,
            signal,
          ),
        );
      } catch (error) {
        if (!(error instanceof MemosError && error.status === 404)) throw error;
        this.#storage.forgetOwnComment(task.name, comment.name);
      }
    }
  }

  // 调用方已持有队列槽位。
  async #revalidate(name: string, now: number, signal?: AbortSignal): Promise<Task | undefined> {
    if (!this.#storage.getTask(name)) throw new Error("不能读取未绑定的任务");
    try {
      signal?.throwIfAborted();
      const memo = await this.#client.getTask(this.#scope, name, signal);
      signal?.throwIfAborted();
      if (!memo) {
        this.#storage.deactivate(name);
        this.#cancel(name);
        return;
      }
      if (this.#storage.observe(memo, now)) this.#cancel(name);
      return this.#storage.getTask(name);
    } catch (error) {
      this.#cancel(name);
      if (error instanceof MemosError && (error.status === 403 || error.status === 404)) {
        this.#storage.deactivate(name);
        return;
      }
      this.#storage.suspend(name);
      throw error;
    }
  }

  // 执行前的完整重读：正文、评论、来源与机器人自有评论权限。预览只读，不修改权限。
  prepare(
    name: string,
    now: number,
    signal?: AbortSignal,
    fixPermissions = true,
  ): Promise<Task | undefined> {
    return this.#serial(async () => {
      try {
        let task = await this.#revalidate(name, now, signal);
        if (!task) return;
        const comments = await this.#client.listComments(this.#scope, task.memo, signal);
        if (this.#storage.recordComments(task, comments, now)) this.#cancel(task.name);
        task = this.#storage.getTask(name)!;
        if (fixPermissions) await this.#permissions(task, signal);
        return task;
      } catch (error) {
        this.#cancel(name);
        if (this.#storage.getTask(name)) this.#storage.suspend(name);
        throw error;
      }
    });
  }

  poll(now: number, signal?: AbortSignal): Promise<void> {
    return this.#serial(async () => {
      try {
        signal?.throwIfAborted();
        const memos = await this.#client.listTasks(this.#scope, signal);
        signal?.throwIfAborted();
        for (const name of this.#storage.applySnapshot(memos, now)) this.#cancel(name);
      } catch (error) {
        // 保留生命周期和事实，但不能在权限未知时继续浏览或发送。
        this.#storage.suspend();
        this.cancelAll();
        throw error;
      }
    });
  }

  revalidate(name: string, now: number, signal?: AbortSignal): Promise<Task | undefined> {
    return this.#serial(() => this.#revalidate(name, now, signal));
  }

  execution(task: Task) {
    this.#storage.assertCurrent(task.name, task.revision);
    const controller = new AbortController();
    const active = this.#active.get(task.name) ?? new Set<AbortController>();
    active.add(controller);
    this.#active.set(task.name, active);
    return {
      signal: controller.signal,
      assertCurrent: () => {
        controller.signal.throwIfAborted();
        this.#storage.assertCurrent(task.name, task.revision);
      },
      close: () => {
        controller.abort(new Error("本轮执行已结束"));
        active.delete(controller);
        if (active.size === 0) this.#active.delete(task.name);
      },
    };
  }
}
