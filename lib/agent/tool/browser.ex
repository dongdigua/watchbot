defmodule Watchbot.Agent.Tool.Browser do
  # 只把只读的浏览工具暴露给模型。每轮调查开独立 MCP 会话，避免并发 agent 踩同一个页面。
  @tools ~w(goto markdown links structuredData waitForState getUrl)

  @spec open(String.t()) :: {:ok, %{client: GenServer.server(), sup: pid()}}
  def open(id) do
    client = {:via, Registry, {Watchbot.Browser.Registry, {id, :client}}}
    session_id = session_id(id)

    opts = [
      name: client,
      transport_name: {:via, Registry, {Watchbot.Browser.Registry, {id, :transport}}},
      # anubis 的 era 探测会从响应头学到 lightpanda 的 "default" 会话，导致所有 agent 共页；
      # 预置唯一的 Mcp-Session-Id，lightpanda 会为它建独立会话并在响应里原样回显。
      transport: {:streamable_http,
       base_url: Application.fetch_env!(:watchbot, :browser),
       headers: %{"mcp-session-id" => session_id}},
      # anubis 的 tool validator ETS 表按 client_info name 命名（:private），并发必须各用各的。
      client_info: %{"name" => "watchbot-#{id}", "version" => "0.1.0"}
    ]

    with {:ok, sup} <- Anubis.Client.start_link(opts), do: {:ok, %{client: client, sup: sup}}
  end

  def close(%{sup: sup}) do
    if Process.alive?(sup), do: Supervisor.stop(sup)
    :ok
  end

  def tools(%{client: client}) do
    # start_link 返回时握手还没完成，先等 initialize 拿到 server capabilities。
    :ok = Anubis.Client.await_ready(client)
    {:ok, %Anubis.MCP.Response{result: %{"tools" => tools}}} = Anubis.Client.list_tools(client)

    for %{"name" => name} = tool <- tools, name in @tools do
      Alloy.Tool.inline(
        name: name,
        description: tool["description"] || name,
        input_schema: Map.delete(tool["inputSchema"] || %{type: "object"}, "$schema"),
        max_result_chars: 16_000,
        execute: fn args, _context -> call(client, name, args) end
      )
    end
  end

  defp call(client, name, args) do
    case Anubis.Client.call_tool(client, name, args) do
      {:ok, %Anubis.MCP.Response{is_error: false, result: result}} -> {:ok, render(result)}
      {:ok, %Anubis.MCP.Response{result: result}} -> {:error, render(result)}
      {:error, _reason} -> {:error, "浏览工具调用失败"}
    end
  end

  # 每个 memo 固定一个会话 id：重试复用、崩溃也不会无限堆积 lightpanda 侧会话。
  defp session_id(id) do
    "watchbot-" <> binary_part(Base.encode16(:crypto.hash(:sha256, id), case: :lower), 0, 32)
  end

  defp render(%{"content" => content}) when is_list(content) do
    content
    |> Enum.map(fn
      %{"type" => "text", "text" => text} -> text
      other -> inspect(other)
    end)
    |> Enum.join("\n")
  end

  defp render(result), do: inspect(result)
end
