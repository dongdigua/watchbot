defmodule Watchbot.Agent.Tool.Submit do
  @behaviour Alloy.Tool

  alias Watchbot.Agent.State

  @impl true
  def name(), do: "submit"

  @impl true
  def description(), do: "提交本轮观察和下次检查计划。提交后结束本轮。"

  @impl true
  def result_type(), do: :structured

  @horizon 30 * 24 * 3600

  @impl true
  def execute(input, context) do
    now = DateTime.utc_now()

    with {:ok, nextcheck} <- nextcheck(input["state"], input["nextcheck"], now),
         {:ok, posted} <- comment(context[:memo], with_nextcheck(input["comment"], nextcheck)),
         :ok <- gotify(input) do
      id = context[:memo]
      state = State.get(id)

      new_goal = if input["goal"] == nil or input["goal"] == "" do state.goal else input["goal"] end
      state = %{
        state
        | goal: new_goal,
          notes: [{{comment_id(posted, id), DateTime.utc_now()}, input["note"]} | (state.notes || [])]
      }

      state = if nextcheck, do: %{state | wakeup: nextcheck}, else: %{state | active: false}
      State.save(id, state)

      {:ok, "结果已接收，本轮结束", %{nextcheck: nextcheck, note: input["note"], goal: new_goal, state: input["state"]}}
    end
  end

  defp comment_id(%{name: name}, _id), do: name

  defp comment_id(nil, id) do
    case Watchbot.Memos.Store.get(id) do
      nil ->
        nil

      %{comments: comments} ->
        robot = Watchbot.Memos.robot()

        case Enum.filter(comments, &(&1.creator == robot)) do
          [] -> nil
          list -> Enum.max_by(list, & &1.update_time, DateTime).name
        end
    end
  end

  # 评论里附上下次检查时间，和 TS 的 progress comment 一致。
  defp with_nextcheck("", _nextcheck), do: ""
  defp with_nextcheck(text, nil), do: text

  defp with_nextcheck(text, nextcheck) do
    text <> "\n\n下次检查：" <> Calendar.strftime(DateTime.shift_zone!(nextcheck, "Asia/Shanghai"), "%m-%d %H:%M")
  end

  defp comment(_id, ""), do: {:ok, nil}

  defp comment(id, text) do
    digest = :crypto.hash(:sha256, id <> text) |> Base.encode16(case: :lower)

    case Watchbot.Memos.comment(id, "bot-" <> binary_part(digest, 0, 32), text) do
      {:ok, :gone} -> {:ok, nil}
      {:ok, comment} -> {:ok, comment}
      {:error, error} -> {:error, Exception.message(error)}
    end
  end

  defp gotify(%{"state" => "satisfied"} = input) do
    # url = Application.fetch_env!(:watchbot, :gotify_url) <> "/message"
    # token = Application.fetch_env!(:watchbot, :gotify_token)

    # case Req.post(url,
    #        headers: [{"x-gotify-key", token}],
    #        form: [title: input["notification"], message: input["comment"]]
    #      ) do
    #   {:ok, %{status: status}} when status in 200..299 -> :ok
    #   {:ok, %{status: status}} -> {:error, "Gotify 请求失败（HTTP #{status}）"}
    #   {:error, _reason} -> {:error, "Gotify 请求失败"}
    # end
    :ok
  end

  defp gotify(_input), do: :ok

  defp nextcheck("ongoing", value, now) when is_binary(value) and value != "" do
    with {:ok, at, _offset} <- DateTime.from_iso8601(value) do
      {:ok, clamp(at, now)}
    else
      {:error, _} -> {:error, "nextcheck 必须是带时区的 ISO 8601 时间"}
    end
  end

  defp nextcheck("ongoing", _, _), do: {:error, "ongoing 必须填写 nextcheck"}
  defp nextcheck(_, value, _now) when value in ["", nil], do: {:ok, nil}
  defp nextcheck(_, _, _), do: {:error, "只有 ongoing 可以填 nextcheck"}

  defp clamp(at, now) do
    min = DateTime.add(now, Application.fetch_env!(:watchbot, :min_interval), :second)
    max = DateTime.add(now, @horizon, :second)
    at = if DateTime.compare(at, min) == :lt, do: min, else: at
    if DateTime.compare(at, max) == :gt, do: max, else: at
  end

  @impl true
  def input_schema() do
    %{
      type: "object",
      properties: %{
        state: %{
          type: "string",
          enum: ["satisfied", "ongoing", "needs_input"],
          description: "satisfied=已满足目标；ongoing=未完成，安排下次检查；needs_input=需要用户补充信息"
        },
        goal: %{
          type: "string",
          description: "若先前无目标，填写目标，若目标有更改，填写更新后的目标，否则留空"
        },
        comment: %{
          type: "string",
          description:
            "如果用户新增/更改的留言有实质性变化，且，相对上次 notes 记录，网页事实有值得评论告诉用户的变化时：直接给用户看的 1-2 句平实结论（尽量 80 字以内）：先说结果和关键新变化；不寒暄、不复述排查过程、不写未变化页面/404/无关项目/内部状态；首次任务可顺带确认正在盯什么；需要用户补充信息也通过此工具发评论。否则（用户输入为无关改动/仅措辞变化，或，网页内容相比上次 notes 无实质变化）填空字符串"
        },
        note: %{
          type: "string",
          description:
            "仅存本地供下轮模型核对的简短事实备忘（不发给用户），记录关键版本号、日期、已核查页面等基线；无则空字符串"
        },
        notification: %{
          type: "string",
          description: "(仅 satisfied) Gotify 通知的标题；其他 state 留空字符串"
        },
        nextcheck: %{
          type: "string",
          description:
            "下次检查的具体时间，带时区的 ISO 8601 字符串；仅 ongoing 需要，其他 state 留空字符串"
        }
      },
      required: ["goal", "state", "comment", "note", "nextcheck"]
    }
  end
end
