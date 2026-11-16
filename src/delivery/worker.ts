import type { MemosClient, TrackingScope } from "../memos/client.ts";
import { GotifyError, type GotifyClient } from "./gotify.ts";
import type { Storage, Task } from "../storage.ts";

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
