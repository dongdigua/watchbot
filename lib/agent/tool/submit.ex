defmodule Watchbot.Agent.Tool.Submit do
  @behaviour Alloy.Tool

  alias Watchbot.Agent.State

  @impl true
  def name(), do: "submit"

  @impl true
  def description(), do: "提交本轮观察和下次检查计划。"

  @impl true
  def result_type(), do: :structured

  @horizon 30 * 24 * 3600

  @impl true
  def execute(input, context) do
    now = DateTime.utc_now()
    id = context[:memo]
    state = State.get(id)

    with {:ok, nextcheck} <- nextcheck(input["state"], input["nextcheck"], now),
         {:ok, text} <- comment_text(input, nextcheck, state),
         {:ok, posted} <- comment(id, text),
         :ok <- gotify(input, text) do
      goal = if input["goal"] in [nil, ""], do: state.goal, else: input["goal"]
      note = String.trim(input["note"] || "")
      notes = state.notes || []
      notes = if note == "", do: notes, else: [{{comment_id(posted, id), now}, note} | notes]

      state = %{state | goal: goal, notes: notes}

      state = if nextcheck, do: %{state | wakeup: nextcheck}, else: %{state | active: false}
      State.save(id, state)

      {:ok, "结果已接收，本轮结束",
       %{
         memo: id,
         state: input["state"],
         comment: input["comment"]["send"],
         nextcheck: nextcheck,
         goal: goal,
         note: input["note"],
       }}
    end
  end

  def comment_text(input, nextcheck, state) do
    comment = input["comment"] || %{}
    text = String.trim(comment["text"] || "")
    forced? = is_nil(state.notes) or input["state"] in ["satisfied", "needs_input"]

    cond do
      text == "" and forced? ->
        {:error, "首轮检查、satisfied、needs_input 都必须发送评论：comment.text 不能为空"}

      text == "" and comment["send"] == true ->
        {:error, "comment.send 为 true 时 comment.text 不能为空"}

      text == "" ->
        {:ok, ""}

      true ->
        {:ok, append_nextcheck(text, nextcheck)}
    end
  end

  defp append_nextcheck(text, nil), do: text

  defp append_nextcheck(text, at) do
    local = DateTime.shift_zone!(at, "Asia/Shanghai")
    text <> "\n\n下次检查：" <> Calendar.strftime(local, "%m-%d %H:%M")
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

  defp comment_id(%{name: name}, _id), do: name

  # 本轮没发评论时，note 归到上一条机器人评论下；从未评论过就挂在 memo 自己身上。
  defp comment_id(nil, id) do
    comments =
      case Watchbot.Memos.Store.get(id) do
        nil -> []
        %{comments: comments} -> comments
      end

    robot = Watchbot.Memos.robot()

    case Enum.filter(comments, &(&1.creator == robot)) do
      [] -> id
      list -> Enum.max_by(list, & &1.update_time, DateTime).name
    end
  end

  defp gotify(%{"state" => "satisfied"} = input, text) do
    url = Application.fetch_env!(:watchbot, :gotify_url) <> "/message"
    token = Application.fetch_env!(:watchbot, :gotify_token)

    case Req.post(url,
           headers: [{"x-gotify-key", token}],
           form: [title: input["notification"], message: text]
         ) do
      {:ok, %{status: status}} when status in 200..299 -> :ok
      {:ok, %{status: status}} -> {:error, "Gotify 请求失败（HTTP #{status}）"}
      {:error, _reason} -> {:error, "Gotify 请求失败"}
    end
  end

  defp gotify(_input, _text), do: :ok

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
          description:
            "首次运行必填：你对用户目标的一两句话理解；之后仅在目标有实质变化时更新，否则留空"
        },
        comment: %{
          type: "object",
          properties: %{
            send: %{
              type: "boolean",
              description:
                "只有用户的新留言需要回复、或网页事实出现了值得告知用户的变化时才填 true（首轮、satisfied、needs_input 必为 true）；否则 false"
            },
            text: %{
              type: "string",
              description:
                "send=true 时给用户看的 1-2 句结论（正文尽量 80 字以内，不含脚注）：只写结果与新变化，禁止提及未变化的追踪项；提及网页新变化须用 markdown footnote [^1] 附上对应页面链接；首次可顺带说明追踪目标，needs_input 时直接提问；send=false 时留空"
            }
          },
          required: ["send"]
        },
        note: %{
          type: "string",
          description:
            "仅存本地供下轮核对的简短备忘（不发给用户）：仅记录新的核对基线与判断依据；无新信息则留空"
        },
        nextcheck: %{
          type: "string",
          description:
            "仅 ongoing 必填：下次检查的具体时间，带时区的 ISO 8601 字符串。按 now 和 Asia/Shanghai 时区选未来时间，除非十分紧迫默认排在白天 7:00~9:00 / 12:00~14:00，避开晚睡前；其他 state 留空字符串"
        },
        notification: %{
          type: "string",
          description: "(仅 satisfied) Gotify 通知的简短标题；其他 state 留空字符串"
        }
      },
      required: ["state", "goal", "comment", "note", "nextcheck"]
    }
  end
end
