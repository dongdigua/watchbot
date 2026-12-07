FROM elixir:1.20-alpine

ENV MIX_ENV=prod \
    MIX_HOME=/app/.mix \
    HEX_HOME=/app/.hex

WORKDIR /app

COPY mix.exs ./
RUN mix deps.get --only prod && mix deps.compile
COPY . .
RUN mix compile

RUN adduser -D app && chown -R app:app /app
USER app

CMD ["mix", "run", "--no-halt"]
