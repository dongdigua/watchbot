import { nullable, obj, oneOf, str } from "@earendil-works/pi-schema";
import { TEST_MODE } from "../config.ts";
import { minimumInterval, normalizeCheckPlan } from "../scheduler.ts";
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
  | {
      status: "submitted";
      result: TrackingResult;
      reviewed: boolean;
      reopened: boolean;
    }
  | { status: "skipped"; reason: string }
  | { status: "replied"; reply: string; reason: string }
  | {
      status: "failed";
      reason: "request" | "cancelled" | "missing_result" | "browser_cleanup";
      httpStatus?: number;
    }
);

type Failure = Extract<InvestigationOutcome, { status: "failed" }>["reason"];

export async function investigate(
  config: ModelConfig,
  context: InvestigationContext,
  browserEndpoint: URL,
  assertCurrent: () => void,
  signal?: AbortSignal,
  onLog?: (event: string, details: Record<string, unknown>) => void,
): Promise<InvestigationOutcome> {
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
  const active = () => {
    signal?.throwIfAborted();
    assertCurrent();
  };
  let result: TrackingResult | undefined;
  let skippedReason: string | undefined;
  let replied: { reply: string; reason: string } | undefined;
  let reviewed = false;
  let reopened = false;
  let httpStatus: number | undefined;
  let snapshots: PageSnapshot[] = [];
  let failure: Failure | undefined;
  let agent: Agent | undefined;
  let browser: Awaited<ReturnType<typeof openBrowser>> | undefined;

  const abort = () => agent?.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    active();
    const sources = taskSources(context.memo, context.comments);
    const minInterval = minimumInterval(context.memo, context.comments);
    const completed = context.taskState === "completed";
    const reviewRequired = !!(
      context.previousInput &&
      context.needsAnalysis &&
      (completed ||
        context.scheduledAt == null ||
        context.scheduledAt > Date.now())
    );

    const finish: AgentTool<typeof resultSchema> = {
      name: "submit_result",
      label: "提交调查结果",
      description:
        "提交本轮观察、快照引文和下次检查计划。提交后结束本轮，不发送任何消息。",
      parameters: resultSchema,
      execute: async (_id, submitted) => {
        active();
        if (result) throw new Error("本轮结果已经提交");
        if (!sources.urls.length && submitted.observation !== "needs_input")
          throw new Error("缺少正文或评论授权来源时必须请求补充");
        const now = Date.now();
        validateResult(submitted, snapshots);
        result = {
          ...submitted,
          nextCheck:
            submitted.nextCheck &&
            normalizeCheckPlan(submitted.nextCheck, now, minInterval),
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
      const reviewSchema = completed
        ? obj({
            action: oneOf(["ignore", "reply", "reopen"], {
              description:
                "ignore=无关改动/措辞润色；reply=直接回答用户对已完成结果的追问；reopen=换新目标/改条件/重新开启追踪",
            }),
            reason: str({ minLength: 1, description: "一句话说明判断依据" }),
            reply: nullable(
              str({
                minLength: 1,
                description:
                  "action 为 reply 时给用户的简短回答；其他 action 为 null",
              }),
            ),
          })
        : obj({
            action: oneOf(["ignore", "investigate"], {
              description:
                "ignore=无关改动/措辞润色，保留原计划；investigate=目标/条件/线索/链接实质变动或用户要求复查，立即调查",
            }),
            reason: str({ minLength: 1, description: "一句话说明判断依据" }),
          });
      let decided = false;
      const review: AgentTool<typeof reviewSchema> = {
        name: "review_change",
        label: "判断改动处理方式",
        description: completed
          ? "比较 previousInput 与当前正文及评论，决定忽略、直接回复追问或重新开启追踪。"
          : "比较 previousInput 与当前正文及评论，决定忽略（保留原计划）或立即调查。",
        parameters: reviewSchema,
        execute: async (_id, decision) => {
          active();
          if (decided) throw new Error("本轮改动已经判断");
          if (!decision.reason.trim()) throw new Error("判断依据不能为空");
          const action = decision.action;
          const replyText = "reply" in decision ? decision.reply : null;
          if (action === "reply") {
            if (!replyText?.trim())
              throw new Error("reply 动作必须提供回复内容");
            replied = { reply: replyText.trim(), reason: decision.reason };
          } else if (replyText !== null) {
            throw new Error("仅 reply 动作可以提供回复内容");
          } else if (action === "ignore") {
            skippedReason = decision.reason;
          } else {
            reviewed = true;
            reopened = action === "reopen";
            tools = await investigationTools();
          }
          decided = true;
          onLog?.("change_review", decision);
          const done = action === "ignore" || action === "reply";
          return {
            content: [
              {
                type: "text",
                text:
                  action === "ignore"
                    ? "无需提前调查，保留原状态与计划，本轮结束。"
                    : action === "reply"
                      ? "已记录回复，保持已完成状态，本轮结束。"
                      : "需要调查，工具现已开放，请继续并提交结果。",
              },
            ],
            details: {},
            terminate: done,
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
            ? "\n当前为用户明确授权的临时联调：正文和原作者评论中的 HTTP、IP 和非默认端口来源也有效，允许私网；联调开关不改变检查周期。按实际证据和时间窗口决定间隔。"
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
      prepareRequest: async () => active(),
      beforeToolCall: async () => {
        active();
        if (result || skippedReason || replied)
          return { block: true, reason: "本轮结果已经提交", terminate: true };
      },
      finishTurn: async () => {
        active();
        if (result || skippedReason || replied) return { action: "end" };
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
            ...(event.isError && {
              reason: submission.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("\n"),
            }),
          });
          return;
        }
        if (event.type !== "message_end" || event.message.role !== "assistant")
          return;
        const content: Record<string, unknown>[] = [];
        for (const block of event.message.content)
          if (block.type === "text")
            content.push({ type: "text", text: block.text });
          else if (block.type === "toolCall" && block.name !== "submit_result")
            content.push({
              type: "toolCall",
              name: block.name,
              arguments: block.arguments,
            });
        if (content.length) onLog("model_output", { content });
      });
    await agent.prompt(investigationInput(context, Date.now()));
    active();
    if (agent.state.errorMessage) failure = "request";
    else if (!result && !skippedReason && !replied) failure = "missing_result";
  } catch {
    failure = signal?.aborted ? "cancelled" : "request";
  } finally {
    signal?.removeEventListener("abort", abort);
    agent?.abort();
    if (browser)
      try {
        await browser.close();
      } catch {
        failure = "browser_cleanup";
      }
  }
  if (!failure && skippedReason)
    return { status: "skipped", reason: skippedReason, snapshots };
  if (!failure && replied)
    return {
      status: "replied",
      reply: replied.reply,
      reason: replied.reason,
      snapshots,
    };
  if (failure || !result)
    return {
      status: "failed",
      reason: failure ?? "missing_result",
      ...(httpStatus !== undefined && { httpStatus }),
      snapshots,
    };
  return { status: "submitted", result, reviewed, reopened, snapshots };
}
