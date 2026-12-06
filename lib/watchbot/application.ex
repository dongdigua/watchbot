defmodule Watchbot.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      {Registry, keys: :unique, name: Watchbot.Agent.Registry},
      {DynamicSupervisor, name: Watchbot.Agent.Supervisor, strategy: :one_for_one},
      {Finch, name: Anubis.Finch},
      {Anubis.Client,
       name: Watchbot.MCP,
       transport: {:streamable_http, base_url: Application.fetch_env!(:watchbot, :browser)},
       client_info: %{"name" => "watchbot", "version" => "0.1.0"}},
      {Watchbot.Agent.Scheduler, nil},
      {Watchbot.Memos, nil},
    ]

    # See https://hexdocs.pm/elixir/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Watchbot.Supervisor]
    Supervisor.start_link(children, opts)
  end
end
