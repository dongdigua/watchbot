defmodule Watchbot.Application do
  # See https://hexdocs.pm/elixir/Application.html
  # for more information on OTP Applications
  @moduledoc false

  use Application

  @impl true
  def start(_type, _args) do
    children = [
      {Registry, keys: :unique, name: Watchbot.Agent.Registry},
      {Registry, keys: :unique, name: Watchbot.Browser.Registry},
      {DynamicSupervisor, name: Watchbot.Agent.Supervisor, strategy: :one_for_one},
      {Finch, name: Anubis.Finch},
      {Watchbot.Agent.Scheduler, nil},
      {Watchbot.Memos, nil},
    ]

    # See https://hexdocs.pm/elixir/Supervisor.html
    # for other strategies and supported options
    opts = [strategy: :one_for_one, name: Watchbot.Supervisor]
    Supervisor.start_link(children, opts)
  end
end
