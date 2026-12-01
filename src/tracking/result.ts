import {
  arr,
  bool,
  nullable,
  obj,
  oneOf,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { normalizeCheckPlan } from "../scheduler.ts";
import type { PageSnapshot } from "../browser/tools.ts";

export const resultSchema = obj({
  observation: oneOf(["satisfied", "uncertain", "needs_input"]),
  changed: bool({
    description:
      "相对 history 最近一次记录，网页事实是否有值得告诉用户的新变化；常规复查无实质变化为 false，首次检查、已达成或待补充时为 true",
  }),
  summary: str({
    minLength: 1,
    description:
      "直接给用户看的 1-2 句平实结论（尽量 80 字以内）：先说结果和关键新变化；不寒暄玩梗、不复述排查过程、不写未变化页面/404/无关项目/内部状态；首次任务可顺带确认正在盯什么",
  }),
  notes: str({
    description:
      "仅存本地供下轮模型核对的简短事实备忘（不发给用户），记录关键版本号、日期、已核查页面等基线；无则空字符串",
  }),
  notification: nullable(
    obj({
      title: str({
        minLength: 1,
        description: "简短直接的事件标题（同时用于 Gotify 与评论首行）",
      }),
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
        description: "一句话说明下次检查的安排依据（仅存日志，不展示给用户）",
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
          "逐字复制该快照 markdown 输出中的连续原文，只挑最直接支撑结论的 1-2 句",
      }),
    }),
    {
      description:
        "用于程序核验的本轮快照原文；satisfied 必须提供 1-2 条最直接证据，uncertain 通常留空或仅在出现实质新进展时保留关键摘录",
    },
  ),
});
export type TrackingResult = Static<typeof resultSchema>;

// 结果契约的唯一校验：提交工具（让模型当轮修正）与持久化（信任边界）共用。
export function validateResult(
  result: TrackingResult,
  snapshots: PageSnapshot[],
): void {
  if (!result.summary.trim()) throw new Error("结论不能为空");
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
