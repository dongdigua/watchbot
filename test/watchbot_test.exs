defmodule WatchbotTest do
  use ExUnit.Case
  doctest Watchbot

  test "greets the world" do
    assert Watchbot.hello() == :world
  end
end
