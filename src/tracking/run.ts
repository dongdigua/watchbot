import { bool, obj, str } from "@earendil-works/pi-schema";
import { MIN_INTERVAL_DAYS, TEST_MODE } from "../runtime.ts";
import {
  Agent,
  type AgentTool,
  type AgentToolResult,
} from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { openBrowser } from "../browser/client.ts";
import { browserTools, type PageSnapshot } from "../browser/tools.ts";
import { taskSources } from "../browser/policy.ts";
import type { ModelConfig } from "../config.ts";
import {
  investigationInput,
  investigationPrompt,
  type InvestigationContext,
} from "./prompts.ts";
import { resultSchema, validateResult, type TrackingResult } from "./result.ts";

export type InvestigationOutcome = {
  snapshots: PageSnapshot[];
} & (
  | { status: "submitted"; result: TrackingResult }
  | { status: "skipped"; reason: string }
  | {
      status: "failed";
      reason: "request" | "cancelled" | "missing_result" | "browser_cleanup";
      httpStatus?: number;
    }
);

export async function investigate(
  config: ModelConfig,
  context: InvestigationContext,
  browserEndpoint: URL,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onLog?: (event: string, details: Record<string, unknown>) => void,
): Promise<InvestigationOutcome> {
  let result: TrackingResult | undefined;
  let skippedReason: string | undefined;
  // shortcut: 旧任务缺少比较基线时先正常调查一次，需要免首次调查时再补迁移。
  const reviewRequired = !!(
    context.previousGoal &&
    context.previousInput &&
    context.canChangeGoal &&
    (context.scheduledAt == null || context.scheduledAt > Date.now())
  );
  let httpStatus: number | undefined;
  let snapshots: PageSnapshot[] = [];
  const model: Model<"openai-responses"> = {
    id: config.model,
    name: config.model,
    api: "openai-responses",
    provider: "tracker-model",
    baseUrl: config.baseUrl,
    reasoning: true,
    input: ["text"],
    // 框架要求这些字段；本接口不使用窗口、输出额度或价格元数据。
    contextWindow: 0,
    maxTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  let agent: Agent | undefined;
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;
  let failure:
    "request" | "cancelled" | "missing_result" | "browser_cleanup" | undefined;
  function active(): void {
    signal?.throwIfAborted();
    assertCurrent();
  }
  const abort = () => agent?.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    active();
    const sources = taskSources(context.memo, context.comments);
    const finish: AgentTool<typeof resultSchema> = {
      name: "submit_result",
      label: "提交调查结果",
      description:
        "提交本轮目标理解、观察、快照引文和下次检查计划。提交后结束本轮，不发送任何消息。",
      parameters: resultSchema,
      execute: async (_id, submitted) => {
        active();
        if (result) throw new Error("本轮结果已经提交");
        if (!sources.urls.length && submitted.observation !== "needs_input")
          throw new Error("缺少正文或评论授权来源时必须请求补充");
        validateResult(
          submitted,
          snapshots,
          context.previousGoal,
          context.canChangeGoal ?? true,
        );
        result = {
          ...submitted,
          nextCheck: submitted.nextCheck && {
            ...submitted.nextCheck,
            intervalDays: Math.max(
              MIN_INTERVAL_DAYS,
              Math.min(30, submitted.nextCheck.intervalDays),
            ),
          },
        };
        return {
          content: [{ type: "text", text: "结果已接收，本轮结束" }],
          details: {},
          terminate: true,
        };
      },
    };
    let tools: AgentTool[] = [finish];
    async function investigationTools(): Promise<AgentTool[]> {
      if (!sources.urls.length) return [finish];
      browser = await openBrowser(
        browserEndpoint,
        new Set(sources.hostnames),
        active,
        signal,
      );
      const adapter = browserTools(browser);
      snapshots = adapter.snapshots;
      return [...adapter.tools, finish];
    }
    if (reviewRequired) {
      const reviewSchema = obj({
        investigate: bool({
          description: "此改动是否需要在原计划之外立即调查",
        }),
        reason: str({ minLength: 1, description: "一句话说明判断依据" }),
      });
      let reviewed = false;
      const review: AgentTool<typeof reviewSchema> = {
        name: "review_change",
        label: "判断改动是否需要提前调查",
        description:
          "比较 previousInput 与当前正文、原作者评论，判断是否需要计划外调查；无需调查则保持原目标、结论和检查时间并结束。",
        parameters: reviewSchema,
        execute: async (_id, decision) => {
          active();
          if (reviewed) throw new Error("本轮改动已经判断");
          if (!decision.reason.trim()) throw new Error("判断依据不能为空");
          if (decision.investigate) tools = await investigationTools();
          else skippedReason = decision.reason;
          reviewed = true;
          onLog?.("change_review", decision);
          return {
            content: [
              {
                type: "text",
                text: decision.investigate
                  ? "需要提前调查，浏览工具现已开放，请继续并提交结果。"
                  : "无需提前调查，保留原检查计划，本轮结束。",
              },
            ],
            details: {},
            terminate: !decision.investigate,
          };
        },
      };
      tools = [review];
    } else {
      tools = await investigationTools();
    }
    agent = new Agent({
      initialState: {
        systemPrompt:
          investigationPrompt +
          (TEST_MODE
            ? "\n当前为用户明确授权的临时联调：正文和原作者评论中的 HTTP、IP 和非默认端口来源也有效，允许私网；检查下限临时为10分钟（intervalDays = 10/1440），上限仍30天。按实际证据和时间窗口决定间隔。"
            : ""),
        model,
        tools,
      },
      identity: { attribution: null },
      toolExecution: "sequential",
      streamFn: (_model, transcript, options) =>
        stream(model, transcript, {
          ...options,
          signal,
          apiKey: config.apiKey,
          samplingParams: {
            reasoning: { effort: config.reasoningLevel },
            include: ["reasoning.encrypted_content"],
          },
          maxRetries: 0,
          cacheRetention: "none",
          fetch: async (input, init) => {
            const response = await fetch(input, { ...init, redirect: "error" });
            httpStatus = response.status;
            return response;
          },
        }),
      prepareNextTurnWithContext: async ({ context: current }) => ({
        context: { ...current, tools },
      }),
      prepareRequest: async () => {
        active();
      },
      beforeToolCall: async () => {
        active();
        if (result || skippedReason)
          return { block: true, reason: "本轮结果已经提交", terminate: true };
      },
      finishTurn: async () => {
        active();
        if (result || skippedReason) return { action: "end" };
      },
    });
    if (onLog)
      agent.subscribe((event) => {
        if (
          event.type === "tool_execution_end" &&
          event.toolName === "submit_result"
        ) {
          const submission = event.result as AgentToolResult<unknown>;
          onLog("result_submission", {
            status: event.isError ? "rejected" : "accepted",
            ...(event.isError
              ? {
                  reason: submission.content
                    .filter((block) => block.type === "text")
                    .map((block) => block.text)
                    .join("\n"),
                }
              : {}),
          });
          return;
        }
        if (event.type !== "message_end" || event.message.role !== "assistant")
          return;
        const content: Record<string, unknown>[] = [];
        for (const block of event.message.content) {
          if (block.type === "text")
            content.push({ type: "text", text: block.text });
          else if (block.type === "toolCall" && block.name !== "submit_result")
            content.push({
              type: "toolCall",
              name: block.name,
              arguments: block.arguments,
            });
        }
        if (content.length) onLog("model_output", { content });
      });
    await agent.prompt(investigationInput(context, Date.now()));
    active();
    if (agent.state.errorMessage) failure = "request";
    else if (!result && !skippedReason) failure = "missing_result";
  } catch {
    failure = signal?.aborted ? "cancelled" : "request";
  } finally {
    signal?.removeEventListener("abort", abort);
    agent?.abort();
    if (browser) {
      try {
        await browser.close();
      } catch {
        failure = "browser_cleanup";
      }
    }
  }
  if (!failure && skippedReason)
    return { status: "skipped", reason: skippedReason, snapshots };
  if (failure || !result)
    return {
      status: "failed",
      reason: failure ?? "missing_result",
      ...(httpStatus === undefined ? {} : { httpStatus }),
      snapshots,
    };
  return { status: "submitted", result, snapshots };
}
