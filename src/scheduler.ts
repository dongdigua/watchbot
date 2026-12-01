import parseDuration from "parse-duration";
import type { Memo } from "./memos/client.ts";
import { authorComments } from "./browser/policy.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MIN_INTERVAL = "12h";

export function minimumInterval(memo: Memo, comments: Memo[] = []): string {
  const inputs = [memo, ...authorComments(memo, comments)].sort(
    (a, b) =>
      (Date.parse(a.updateTime) || 0) - (Date.parse(b.updateTime) || 0) ||
      a.name.localeCompare(b.name),
  );
  let minimum = DEFAULT_MIN_INTERVAL;
  for (const input of inputs)
    for (const match of input.content.matchAll(
      /\bmin_interval\(([^()"'`\r\n]+)\)/g,
    )) {
      const value = match[1];
      const milliseconds = value.length > 100 ? null : parseDuration(value);
      if (
        milliseconds !== null &&
        milliseconds >= 1 &&
        milliseconds <= 30 * DAY_MS
      )
        minimum = value;
    }
  return minimum;
}

export interface CheckPlan {
  interval: string;
  reason: string;
}

export function normalizeCheckPlan(
  plan: CheckPlan,
  minInterval = DEFAULT_MIN_INTERVAL,
): CheckPlan {
  const interval =
    typeof plan.interval === "string" && plan.interval.length <= 100
      ? parseDuration(plan.interval)
      : null;
  if (interval === null || !Number.isFinite(interval) || !plan.reason.trim())
    throw new Error("模型检查计划必须包含有效间隔及原因");
  if (interval < parseDuration(minInterval)!)
    return { ...plan, interval: minInterval };
  if (interval > 30 * DAY_MS) return { ...plan, interval: "30d" };
  return plan;
}

export function nextCheckAt(
  plan: CheckPlan,
  now: number,
  minInterval = DEFAULT_MIN_INTERVAL,
): number {
  const { interval } = normalizeCheckPlan(plan, minInterval);
  return now + Math.round(parseDuration(interval)!);
}
