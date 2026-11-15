# Real OpenSSH server for manual / docker tests (TEST-13). Not part of the extension package.
FROM alpine:3.20
RUN apk add --no-cache openssh openssh-sftp-server sudo xauth xdpyinfo docker-cli \
 && sed -i -E 's/^#?X11Forwarding .*/X11Forwarding yes/' /etc/ssh/sshd_config \
 && echo 'subroot ALL=(ALL) ALL' > /etc/sudoers.d/subroot && chmod 440 /etc/sudoers.d/subroot \
 && ssh-keygen -A \
 && adduser -D -s /bin/sh subroot \
 && echo 'subroot:testpass' | chpasswd \
 && mkdir -p /home/subroot/.ssh && chown subroot:subroot /home/subroot/.ssh && chmod 700 /home/subroot/.ssh \
 && sed -i -E 's/^#?PasswordAuthentication .*/PasswordAuthentication yes/' /etc/ssh/sshd_config \
 && sed -i -E 's/^#?AllowTcpForwarding .*/AllowTcpForwarding yes/' /etc/ssh/sshd_config \
 && echo 'hello from target' > /home/subroot/hello.txt && chown subroot:subroot /home/subroot/hello.txt
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
