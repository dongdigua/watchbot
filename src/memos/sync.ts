import { Storage, type Task } from "../storage.ts";
import {
  MemosClient,
  MemosError,
  type Memo,
  type TrackingScope,
} from "./client.ts";

type TaskClient = Pick<MemosClient, "listTasks" | "getTask">;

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
    for (const controller of this.#active.get(name) ?? []) {
      controller.abort(new Error("任务授权未确认、已撤销或修订已失效"));
    }
  }

  cancelAll(): void {
    for (const name of this.#active.keys()) this.#cancel(name);
  }

  async poll(now: number, signal?: AbortSignal): Promise<void> {
    return this.#serial(async () => {
      try {
        signal?.throwIfAborted();
        const memos = await this.#client.listTasks(this.#scope, signal);
        signal?.throwIfAborted();
        const changed = this.#storage.applySnapshot(memos, now);
        for (const name of changed) this.#cancel(name);
      } catch (error) {
        // 保留生命周期和事实，但不能在权限未知时继续浏览或发送。
        this.#storage.suspend();
        this.cancelAll();
        throw error;
      }
    });
  }

  async revalidate(
    name: string,
    now: number,
    signal?: AbortSignal,
  ): Promise<Task | undefined> {
    return this.#serial(async () => {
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
        if (
          error instanceof MemosError &&
          (error.status === 403 || error.status === 404)
        ) {
          this.#storage.deactivate(name);
          return;
        }
        this.#storage.suspend(name);
        throw error;
      }
    });
  }

  suspend(name: string): void {
    this.#storage.suspend(name);
    this.#cancel(name);
  }

  comments(task: Task, comments: Memo[], now: number): void {
    if (this.#storage.recordComments(task, comments, now))
      this.#cancel(task.name);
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
