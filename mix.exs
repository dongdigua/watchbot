defmodule Watchbot.MixProject do
  use Mix.Project

  def project do
    [
      app: :watchbot,
      version: "0.1.0",
      elixir: "~> 1.20",
      start_permanent: Mix.env() == :prod,
      deps: deps()
    ]
  end

  # Run "mix help compile.app" to learn about applications.
  def application do
    [
      extra_applications: [:logger],
      mod: {Watchbot.Application, []}
    ]
  end

  # Run "mix help deps" to learn about dependencies.
  defp deps do
    [
      {:alloy, "~> 0.16"},
      {:anubis_mcp, "~> 2.2"},
      {:ex_json_schema, "~> 0.11.5"},
      {:req, "~> 0.7"},
      {:tzdata, "~> 1.2"},
    ]
  end
end
