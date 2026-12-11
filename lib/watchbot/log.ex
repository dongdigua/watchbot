defmodule Watchbot.Log do
  @moduledoc "单行事件日志：`event key=value ...`，nil 字段略过。"

  require Logger

  @spec log(String.t(), map() | term()) :: :ok
  def log(event, details \\ %{})

  def log(event, details) when is_list(details), do: log_fields(event, details)

  def log(event, details) when not is_map(details) or is_struct(details),
    do: log(event, %{result: details})

  def log(event, details), do: log_fields(event, details)

  defp log_fields(event, details) do
    fields =
      details
      |> Enum.reject(fn {_key, value} -> is_nil(value) end)
      |> Enum.map_join(" ", fn {key, value} -> "#{key}=#{format(value)}" end)

    Logger.info(if fields == "", do: event, else: event <> " " <> fields)
  end

  defp format(value) when is_binary(value), do: inspect(value)
  defp format(%DateTime{} = value), do: DateTime.to_iso8601(value)
  defp format(value) when is_atom(value) or is_number(value), do: inspect(value)
  defp format(value), do: inspect(value, limit: 20)
end
