defmodule Watchbot.Agent.Tool.ReviewChange do
  @behaviour Alloy.Tool

  @impl true
  def name(), do: "review_change"

  @impl true
  def description(), do: "判断用户改动如何处理"

  @impl true
  def input_schema() do
    %{
      type: "object",
      properties: %{
        ignore: %{
          type: "boolean",
          description:
            "true=无关改动/措辞润色，保留原状态与计划；false=目标、条件、线索或链接有实质变化，或用户要求复查，立即调查"
        }
      },
      required: ["ignore"]
    }
  end

  @impl true
  def execute(input, _context) do
    ignore = input["ignore"]

    text =
      if ignore,
        do: "无需立即调查，保留原状态与计划，本轮结束。",
        else: "需要调查，工具已开放，请继续并提交结果。"

    {:ok, text, %{ignore: ignore}}
  end

  @impl true
  def result_type(), do: :structured
end
