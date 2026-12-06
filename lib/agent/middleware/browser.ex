defmodule Watchbot.Agent.Middleware.Browser do
  @behaviour Alloy.Middleware

  @url ~r{https://[^\s<>"'`]+}
  @trailing ~r/[.,;:!?，。；：！？、）】》〉」』]+$/

  @impl true
  def call(:before_tool_call, state) do
    call = state.config.context[:current_tool_call]
    url = get_in(call, [:input, "url"])

    if allowed?(url, hosts(state.config.context[:memo])) do
      state
    else
      {:block, "只能浏览任务正文和原作者评论里出现的 HTTPS 链接"}
    end
  end

  def call(_hook, state), do: state

  defp allowed?(url, _hosts) when not is_binary(url), do: true

  defp allowed?(url, hosts) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host} when is_binary(host) -> host in hosts
      _ -> false
    end
  end

  # 只有原作者（人类）的评论能补充授权，机器人评论不算。
  defp hosts(id) do
    case Watchbot.Memos.Store.get(id) do
      %{memo: memo, comments: comments} ->
        body =
          [memo.content | for(c <- comments, c.creator == memo.creator, do: c.content)]
          |> Enum.join("\n")

        @url
        |> Regex.scan(body)
        |> Enum.map(fn [url] -> URI.parse(String.replace(url, @trailing, "")).host end)
        |> Enum.filter(&is_binary/1)
        |> Enum.uniq()

      nil ->
        []
    end
  end
end
