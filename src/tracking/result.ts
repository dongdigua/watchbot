import {
  arr,
  nullable,
  num,
  obj,
  oneOf,
  str,
  type Static,
} from "@earendil-works/pi-schema";

export const resultSchema = obj({
  goal: str({ minLength: 1, description: "用户正在等待的具体目标和完成条件" }),
  goalChange: oneOf(["new", "same", "unclear"], {
    description: "是否明确更换历史目标；仅改措辞应为 same",
  }),
  observation: oneOf([
    "satisfied",
    "not_satisfied",
    "uncertain",
    "needs_input",
  ]),
  summary: str({ minLength: 1 }),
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
      reason: str({ minLength: 1 }),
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
