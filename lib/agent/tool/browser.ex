defmodule Watchbot.Agent.Tool.Browser do
  # 只把只读的浏览工具暴露给模型。
  @client Watchbot.MCP
  @tools ~w(goto markdown links structuredData waitForState getUrl)

  def tools() do
    {:ok, %Anubis.MCP.Response{result: %{"tools" => tools}}} =
      Anubis.Client.list_tools(@client)

    for %{"name" => name} = tool <- tools, name in @tools do
      Alloy.Tool.inline(
        name: name,
        description: tool["description"] || name,
        input_schema: Map.delete(tool["inputSchema"] || %{type: "object"}, "$schema"),
        max_result_chars: 16_000,
        execute: fn args, _context -> call(name, args) end
      )
    end
  end

  defp call(name, args) do
    case Anubis.Client.call_tool(@client, name, args) do
      {:ok, %Anubis.MCP.Response{is_error: false, result: result}} -> {:ok, render(result)}
      {:ok, %Anubis.MCP.Response{result: result}} -> {:error, render(result)}
      {:error, _reason} -> {:error, "浏览工具调用失败"}
    end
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
