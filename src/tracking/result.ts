import {
  arr,
  nullable,
  obj,
  oneOf,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { normalizeCheckPlan } from "../scheduler.ts";
import type { PageSnapshot } from "../browser/tools.ts";

export const resultSchema = obj({
  goal: str({
    minLength: 1,
    description: "一句话写明用户等待的目标与完成条件，不重复来源 URL",
  }),
  goalChange: oneOf(["new", "same", "unclear"], {
    description: "是否明确更换历史目标；仅改措辞应为 same",
  }),
  observation: oneOf(["satisfied", "uncertain", "needs_input"]),
  summary: str({
    minLength: 1,
    description:
      "一两句话给出本轮结论与关键变化；不复述用户条件、不描述抓取过程（程序会自动附证据）",
  }),
  notification: nullable(
    obj({
      title: str({ minLength: 1, description: "Gotify 通知标题" }),
    }),
  ),
  question: nullable(str({ minLength: 1 })),
  nextCheck: nullable(
    obj({
      interval: str({
        minLength: 1,
        maxLength: 100,
        description:
          "下次检查间隔，go duration 风味的时长字符串，例如 12h、13h30m、2d；下限使用输入的 minInterval，上限 30 天",
      }),
      reason: str({
        minLength: 1,
        description: "一句话说明下次检查的安排依据",
      }),
    }),
  ),
  evidence: arr(
    obj({
      snapshotId: str({
        minLength: 1,
        description: "本轮 markdown 工具返回的快照 ID；历史轮次的 ID 无效",
      }),
      quote: str({
        minLength: 1,
        description:
          "逐字复制该快照 markdown 输出中的连续原文",
      }),
    }),
  ),
});
export type TrackingResult = Static<typeof resultSchema>;

// 结果契约的唯一校验：提交工具（让模型当轮修正）与持久化（信任边界）共用。
export function validateResult(
  result: TrackingResult,
  snapshots: PageSnapshot[],
  previousGoal: { description: string; completed: boolean } | undefined,
  canChangeGoal: boolean,
): void {
  if (!result.goal.trim() || !result.summary.trim())
    throw new Error("目标与结论不能为空");
  if (previousGoal && !canChangeGoal && result.goalChange !== "same")
    throw new Error("没有用户修订不能改变目标");
  if (result.goalChange === "same" && !previousGoal)
    throw new Error("首次目标不能为 same");
  if (result.goalChange === "unclear" && result.observation !== "needs_input")
    throw new Error("目标不明必须待补充");
  if (result.observation === "needs_input") {
    if (!result.question?.trim() || result.nextCheck !== null)
      throw new Error("待补充必须有问题且无计划");
  } else if (result.question !== null) {
    throw new Error("非待补充结果不应包含问题");
  }
  if (result.observation === "satisfied") {
    if (!result.notification?.title.trim())
      throw new Error("确认结果缺少 Gotify 标题");
    if (!result.evidence.length || result.nextCheck !== null)
      throw new Error("确认事件必须有本轮证据，完成后不再安排检查");
  } else if (result.notification !== null) {
    throw new Error("未确认目标不能发送通知");
  }
  if (result.observation === "uncertain") {
    if (!result.nextCheck) throw new Error("未完成观察必须安排检查");
    normalizeCheckPlan(result.nextCheck);
  }
  for (const evidence of result.evidence) {
    const page = snapshots.find((item) => item.id === evidence.snapshotId);
    if (!page)
      throw new Error(
        "结果证据无效：快照 ID 不属于本轮，只能用本轮工具返回的 ID",
      );
    if (
      page.httpStatus < 200 ||
      page.httpStatus >= 300 ||
      !page.text.trim() ||
      page.text.includes("[truncated]")
    )
      throw new Error("结果证据无效：该快照非 2xx、空白或已截断，不能作为证据");
    if (!evidence.quote.trim()) throw new Error("结果证据无效：引文不能为空");
    if (!page.text.includes(evidence.quote))
      throw new Error(
        "结果证据无效：引文不是快照原文，请从 markdown 输出连续逐字复制，不要改写、拼接或合并折行",
      );
  }
}
