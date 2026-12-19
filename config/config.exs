import Config

config :logger,
  level: :info,
  default_formatter: [format: "[$level] $message\n"]

config :elixir, :time_zone_database, Tzdata.TimeZoneDatabase

config :tzdata, :autoupdate, :disabled

config :watchbot,
  storage_dir: "./data",
  min_interval: 3600, # agent 一般都比较懒，不会频繁轮询
  sync_interval: 3600
