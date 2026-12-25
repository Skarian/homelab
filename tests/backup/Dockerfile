FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
ARG DEBIAN_FRONTEND=noninteractive
RUN apt-get update -qq && apt-get install -y --no-install-recommends ca-certificates curl jq openssl unzip && \
    curl -fsSL https://enterprise.proxmox.com/debian/proxmox-archive-keyring-trixie.gpg -o /usr/share/keyrings/proxmox-archive-keyring.gpg && \
    echo '136673be77aba35dcce385b28737689ad64fd785a797e57897589aed08db6e45  /usr/share/keyrings/proxmox-archive-keyring.gpg' | sha256sum -c - && \
    echo 'deb [signed-by=/usr/share/keyrings/proxmox-archive-keyring.gpg] https://download.proxmox.com/debian/pbs trixie pbs-no-subscription' > /etc/apt/sources.list.d/pbs.list && \
    apt-get update -o APT::Update::Error-Mode=any -qq && \
    apt-get install -y --no-install-recommends proxmox-backup-server=4.2.16-3 proxmox-backup-client=4.2.16-2 && \
    rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://downloads.rclone.org/v1.76.1/rclone-v1.76.1-linux-amd64.zip -o /tmp/rclone.zip && \
    echo '76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31  /tmp/rclone.zip' | sha256sum -c - && \
    unzip -jp /tmp/rclone.zip '*/rclone' > /usr/local/bin/rclone && chmod 755 /usr/local/bin/rclone && rm /tmp/rclone.zip
WORKDIR /fixture
ENTRYPOINT ["bash", "/test/rehearse.sh"]
