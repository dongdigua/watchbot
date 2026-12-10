defmodule Watchbot.Agent.Tool.Browser do
  # 只把只读的浏览工具暴露给模型。每轮调查开独立 MCP 会话，避免并发 agent 踩同一个页面。
  require Logger

  @tools ~w(goto markdown links structuredData waitForState getUrl)
  @mcp_path "/mcp"

  @spec open(String.t()) :: {:ok, %{client: GenServer.server(), sup: pid(), session: String.t()}}
  def open(id) do
    client = {:via, Registry, {Watchbot.Browser.Registry, {id, :client}}}
    session = session_id(id)

    opts = [
      name: client,
      transport_name: {:via, Registry, {Watchbot.Browser.Registry, {id, :transport}}},
      # anubis 的 era 探测会从响应头学到 lightpanda 的 "default" 会话，导致所有 agent 共页；
      # 预置唯一的 Mcp-Session-Id，lightpanda 会为它建独立会话并在响应里原样回显。
      transport: {:streamable_http,
       base_url: Application.fetch_env!(:watchbot, :browser),
       headers: %{"mcp-session-id" => session}},
      # anubis 的 tool validator ETS 表按 client_info name 命名（:private），并发必须各用各的。
      client_info: %{"name" => "watchbot-#{id}", "version" => "0.1.0"}
    ]

    with {:ok, sup} <- Anubis.Client.start_link(opts),
         do: {:ok, %{client: client, sup: sup, session: session}}
  end

  @doc """
  释放会话：先对 /mcp 发 DELETE（5s 超时），再停客户端。

  和 TS 版一致：会话只能靠 DELETE 关闭，远端不支持（405）说明无法释放，必须记错，
  否则 lightpanda 会一直留着页面，内存只涨不降。进程被 kill 时这里不会执行，
  靠部署侧 `--http-session-timeout` 兜底。
  """
  def close(%{sup: sup, session: session}) do
    release(session)
    stop(sup)
    :ok
  end

  defp stop(sup) do
    try do
      if Process.alive?(sup), do: Supervisor.stop(sup)
    catch
      kind, reason ->
        Logger.error("browser client close failed: #{inspect(kind)} #{inspect(reason)}")
    end
  end

  defp release(session) do
    url = Application.fetch_env!(:watchbot, :browser) <> @mcp_path

    case Req.delete(url, headers: [{"mcp-session-id", session}], receive_timeout: 5_000) do
      {:ok, %{status: status}} when status in 200..299 ->
        :ok

      # 会话已被远端回收，无需再删。
      {:ok, %{status: 404}} ->
        :ok

      {:ok, %{status: 405}} ->
        Logger.error("browser does not support releasing MCP sessions (DELETE 405), lightpanda will keep the memory")

      {:ok, %{status: status}} ->
        Logger.warning("browser session release failed: HTTP #{status}")

      {:error, reason} ->
        Logger.warning("browser session release failed: #{Exception.message(reason)}")
    end
  rescue
    # 清理失败不能中断 after 里的 stop，也不能让已经完成的调查变成崩溃。
    error -> Logger.warning("browser session release failed: #{Exception.message(error)}")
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

  # 每轮调查一个新会话 id：lightpanda 关闭后会把该 id 永久废弃，复用只能拿到 404
  # "Session ended, start a new one"。前缀保留 memo 摘要，便于在 session_list 里认出泄漏来源。
  defp session_id(id) do
    memo = binary_part(Base.encode16(:crypto.hash(:sha256, id), case: :lower), 0, 8)
    "watchbot-" <> memo <> "-" <> Base.encode16(:crypto.strong_rand_bytes(8), case: :lower)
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
