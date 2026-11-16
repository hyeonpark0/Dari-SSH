#!/bin/sh
# Scenario 36: gives ops the group that owns the mounted Docker socket (like the docker group on a
# real server; Docker Desktop's socket is root:root, so that group is root), then runs sshd.
# COMPOSE_MODE=v1 moves the v2 plugin to /usr/local/bin/docker-compose (the standalone command).
if [ -S /var/run/docker.sock ]; then
    gid=$(stat -c %g /var/run/docker.sock)
    group=$(awk -F: -v g="$gid" '$3 == g { print $1; exit }' /etc/group)
    if [ -z "$group" ]; then
        group=dockersock
        addgroup -g "$gid" "$group"
    fi
    addgroup ops "$group"
fi
if [ "$COMPOSE_MODE" = v1 ]; then
    mv /usr/libexec/docker/cli-plugins/docker-compose /usr/local/bin/docker-compose
fi
exec /entrypoint.sh "$@"
