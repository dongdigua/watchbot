import { serviceEndpoint } from "./config.ts";
import type { MemosClient, TrackingScope } from "./memos/client.ts";
import type { Storage, Task } from "./storage.ts";

export class GotifyError extends Error {
  readonly status: number | undefined;

  constructor(status?: number) {
    super(status ? `Gotify 未接受通知（HTTP ${status}）` : "Gotify 请求失败");
    this.status = status;
  }
}

export class GotifyClient {
  #base: URL;
  #token: string;

  constructor(base: string, token: string) {
    this.#base = serviceEndpoint(base, token, "Gotify");
    this.#token = token;
  }

  async send(title: string, body: string, signal?: AbortSignal): Promise<string> {
    let response: Response;
    try {
      response = await fetch(new URL("message", this.#base), {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "X-Gotify-Key": this.#token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title, message: body, priority: 5 }),
      });
    } catch {
      signal?.throwIfAborted();
      throw new GotifyError();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GotifyError(response.status);
    }
    // 2xx 即发送成功；消息 ID 尽力解析，解析失败不触发重试以免重复通知。
    try {
      const body = (await response.json()) as { id?: unknown };
      if (Number.isSafeInteger(body.id) && Number(body.id) > 0) return String(body.id);
    } catch {
      /* 解析失败不影响发送结果。 */
    }
    return "";
  }
}

export async function deliverPending(
  storage: Storage,
  memos: Pick<MemosClient, "createComment" | "taskLink">,
  gotify: Pick<GotifyClient, "send">,
  scope: TrackingScope,
  prepare: (name: string) => Promise<Task | undefined>,
  signal: AbortSignal,
  log: (event: string, details: Record<string, unknown>) => void,
): Promise<void> {
  for (const delivery of storage.dueDeliveries(Date.now())) {
    if (signal.aborted) return;
    try {
      const current = await prepare(delivery.task);
      if (!current) continue;
      const task = storage.assertCurrent(delivery.task, delivery.revision);
      signal.throwIfAborted();
      let remoteName: string;
      if (delivery.channel === "comment") {
        const comment = await memos.createComment(
          scope,
          task.memo,
          delivery.id,
          delivery.content,
          signal,
        );
        storage.rememberOwnComment(task.name, comment);
        remoteName = comment.name;
      } else {
        const notification = JSON.parse(delivery.content) as {
          title: string;
          body: string;
        };
        remoteName = await gotify.send(
          notification.title,
          `${notification.body}\n\n任务：${memos.taskLink(task.name)}`,
          signal,
        );
      }
      storage.finishDelivery(delivery.id, remoteName);
      log("delivered", {
        task: delivery.task,
        channel: delivery.channel,
        id: delivery.id,
      });
    } catch (error) {
      storage.retryDelivery(delivery.id, Date.now());
      log("delivery_retry", {
        httpStatus: error instanceof GotifyError ? error.status : undefined,
        task: delivery.task,
        channel: delivery.channel,
        id: delivery.id,
      });
    }
  }
}
