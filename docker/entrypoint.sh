#!/bin/sh
# Runs the bots as the unprivileged `node` user. The Matrix crypto store lives
# in /app/matrix, usually a persistent volume: one created by an image that
# ran as root is handed to `node` before privileges are dropped.
set -eu

if [ "$(id -u)" = "0" ]; then
  mkdir -p /app/matrix
  chown -R node:node /app/matrix
  # npm writes its cache and logs under HOME.
  export HOME=/home/node
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
