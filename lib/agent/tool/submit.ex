defmodule Watchbot.Agent.Tool.Submit do
  @behaviour Alloy.Tool

  @impl true
  def name(), do: "submit"

  @impl true
  def description(), do: "提交本轮观察和下次检查计划。提交后结束本轮，不发送消息。"

  @impl true
  def input_schema() do
    %{
      type: "object",
      properties: %{
        changed: %{
          type: "boolean",
          description:
            "相对上次 notes 记录，网页事实是否有值得发送评论告诉用户的新变化；常规复查无实质变化为 false，首次检查、已达成或待补充时为 true"
        },
        observation: %{
          type: "string",
          enum: ["satisfied", "ongoing", "needs_input"],
          description: "satisfied=已满足目标；ongoing=未完成，安排下次检查；needs_input=需要用户补充信息"
        },
        comment: %{
          type: "string",
          description:
            "直接给用户看的 1-2 句平实结论（尽量 80 字以内）：先说结果和关键新变化；不寒暄、不复述排查过程、不写未变化页面/404/无关项目/内部状态；首次任务可顺带确认正在盯什么；需要用户补充信息也通过此工具发评论"
        },
        note: %{
          type: "string",
          description:
            "仅存本地供下轮模型核对的简短事实备忘（不发给用户），记录关键版本号、日期、已核查页面等基线；无则空字符串"
        },
        notification: %{
          type: "string",
          description: "(仅 satisfied) Gotify 通知的标题；其他 observation 留空字符串"
        },
        nextcheck: %{
          type: "string",
          description:
            "下次检查的具体时间，带时区的 ISO 8601 字符串；仅 ongoing 需要，其他 observation 留空字符串"
        }
      },
      required: ["changed", "observation", "comment", "note", "nextcheck"]
    }
  end
end
