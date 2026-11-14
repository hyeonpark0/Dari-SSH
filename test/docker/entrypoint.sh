#!/bin/sh
# Installs an authorized key passed in $AUTHORIZED_KEY, then runs sshd with any extra -o options.
if [ -n "$AUTHORIZED_KEY" ]; then
    echo "$AUTHORIZED_KEY" > /home/subroot/.ssh/authorized_keys
    chown subroot:subroot /home/subroot/.ssh/authorized_keys
    chmod 600 /home/subroot/.ssh/authorized_keys
fi
exec /usr/sbin/sshd -D -e "$@"
