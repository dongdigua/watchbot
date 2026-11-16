import { MIN_INTERVAL_DAYS } from "./runtime.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface CheckPlan {
  intervalDays: number;
  reason: string;
}

export function nextCheckAt(plan: CheckPlan, now: number): number {
  if (!Number.isFinite(plan.intervalDays) || !plan.reason.trim()) {
    throw new Error("模型检查计划必须包含有效间隔及原因");
  }
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8.64e15 - 30 * DAY_MS) {
    throw new Error("检查计划基准时间无效");
  }
  const days = Math.max(MIN_INTERVAL_DAYS, Math.min(30, plan.intervalDays));
  return now + Math.round(days * DAY_MS);
}
