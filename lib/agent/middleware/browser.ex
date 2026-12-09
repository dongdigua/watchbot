defmodule Watchbot.Agent.Middleware.Browser do
  @behaviour Alloy.Middleware

  @url ~r{https://[^\s<>"'`]+}
  @trailing ~r/[.,;:!?，。；：！？、）】》〉」』]+$/

  # 代码托管平台太宽，授权收窄到 host/user。
  @forges ~w(github.com gitlab.com codeberg.org)

  @impl true
  def call(:before_tool_call, state) do
    call = state.config.context[:current_tool_call]
    url = get_in(call, [:input, "url"])

    if allowed?(url, scopes(state.config.context[:memo])) do
      state
    else
      {:block, "只能浏览任务正文和原作者评论里出现的 HTTPS 链接"}
    end
  end

  def call(_hook, state), do: state

  defp allowed?(url, _scopes) when not is_binary(url), do: true

  defp allowed?(url, scopes) do
    case URI.parse(url) do
      %URI{scheme: "https", host: host, path: path} when is_binary(host) ->
        Enum.any?(scopes, &in_scope?(&1, host, path || ""))

      _ ->
        false
    end
  end

  defp in_scope?({:host, allowed}, host, _path), do: allowed == host

  defp in_scope?({:path, allowed, prefix}, host, path),
    do: allowed == host and (path == prefix or String.starts_with?(path, prefix <> "/"))

  defp in_scope?(_scope, _host, _path), do: false

  # 只有原作者（人类）的评论能补充授权，机器人评论不算。
  defp scopes(id) do
    case Watchbot.Memos.Store.get(id) do
      %{memo: memo, comments: comments} ->
        body =
          [memo.content | for(c <- comments, c.creator == memo.creator, do: c.content)]
          |> Enum.join("\n")

        @url
        |> Regex.scan(body)
        |> Enum.flat_map(fn [url] -> scope(URI.parse(String.replace(url, @trailing, ""))) end)
        |> Enum.uniq()

      nil ->
        []
    end
  end

  defp scope(%URI{scheme: "https", host: host, path: path}) when is_binary(host) do
    case segments(path) do
      [user | _] when host in @forges -> [{:path, host, "/" <> user}]
      _ -> [{:host, host}]
    end
  end

  defp scope(_uri), do: []

  defp segments(nil), do: []
  defp segments(path), do: String.split(path, "/", trim: true)
end
