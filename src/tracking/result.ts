import {
  arr,
  nullable,
  num,
  obj,
  oneOf,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import type { PageSnapshot } from "../browser/tools.ts";

export const resultSchema = obj({
  goal: str({
    minLength: 1,
    description: "一句话写明用户等待的目标与完成条件，不重复来源 URL",
  }),
  goalChange: oneOf(["new", "same", "unclear"], {
    description: "是否明确更换历史目标；仅改措辞应为 same",
  }),
  observation: oneOf([
    "satisfied",
    "not_satisfied",
    "uncertain",
    "needs_input",
  ]),
  summary: str({
    minLength: 1,
    description:
      "一两句话给出本轮结论与关键变化；不复述用户条件、不描述抓取过程、不重复 URL/HTTP 状态/抓取时间（程序自动附证据）",
  }),
  notification: nullable(
    obj({
      title: str({ minLength: 1, description: "Gotify 通知标题，由你撰写" }),
      body: str({
        minLength: 1,
        description:
          "Gotify 通知正文：发生了什么、为何满足用户条件及证据来源，由你撰写",
      }),
    }),
  ),
  question: nullable(str({ minLength: 1 })),
  nextCheck: nullable(
    obj({
      intervalDays: num({
        description: "下次常规检查间隔，建议 1–30 天；由服务强制限制",
      }),
      reason: str({
        minLength: 1,
        description: "一句话说明下次检查的安排依据",
      }),
    }),
  ),
  evidence: arr(
    obj({
      snapshotId: str({ minLength: 1 }),
      quote: str({
        minLength: 1,
        description: "逐字复制快照正文中的原文，不改写或省略拼接",
      }),
    }),
  ),
  timeClues: arr(
    str({
      minLength: 1,
      description: "区分预计时间、事件时间与页面更新时间；说明不确定性",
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
    if (!result.notification?.title.trim() || !result.notification.body.trim())
      throw new Error("确认结果缺少 Gotify 标题或正文");
    if (!result.evidence.length || result.nextCheck !== null)
      throw new Error("确认事件必须有本轮证据，完成后不再安排检查");
  } else if (result.notification !== null) {
    throw new Error("未确认目标不能发送通知");
  }
  if (
    (result.observation === "satisfied" ||
      result.observation === "not_satisfied") &&
    !result.evidence.length
  )
    throw new Error("观察缺少证据");
  if (
    (result.observation === "uncertain" ||
      result.observation === "not_satisfied") &&
    (!result.nextCheck ||
      !Number.isFinite(result.nextCheck.intervalDays) ||
      !result.nextCheck.reason.trim())
  )
    throw new Error("未完成观察必须安排检查");
  for (const evidence of result.evidence) {
    const page = snapshots.find((item) => item.id === evidence.snapshotId);
    if (
      !page ||
      page.httpStatus < 200 ||
      page.httpStatus >= 300 ||
      !page.text.trim() ||
      page.text.includes("[truncated]") ||
      !evidence.quote.trim() ||
      !page.text.includes(evidence.quote)
    )
      throw new Error("结果证据无效");
  }
}
