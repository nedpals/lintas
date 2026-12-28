#!/bin/sh
set -eu

database_path="${DATABASE_PATH:-/data/lintas.sqlite}"
data_dir="$(dirname "$database_path")"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$data_dir"
  chown -R node:node "$data_dir"
  exec su-exec node "$@"
fi

exec "$@"
