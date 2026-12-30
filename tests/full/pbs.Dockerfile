# The PBS version from tests/backup, plus what platform/dashboard.py expects on the backup VM.
FROM full-pbs-base
RUN rm -f /etc/apt/sources.list.d/pbs-enterprise.sources && apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 openssh-server && rm -rf /var/lib/apt/lists/* && \
    mkdir -p /run/sshd && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' > /etc/ssh/sshd_config.d/key-only.conf
ENTRYPOINT ["bash", "/pbs.sh"]
