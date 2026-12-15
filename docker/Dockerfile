FROM kalilinux/kali-rolling

LABEL org.opencontainers.image.title="HackerAI Agent Sandbox"
LABEL org.opencontainers.image.description="AI Agent Penetration Testing Environment with Comprehensive Automated Tools"
LABEL org.opencontainers.image.source="https://github.com/hackerai-tech/hackerai"
LABEL org.opencontainers.image.vendor="HackerAI"

# ============================================================================
# Environment Variables
# ============================================================================
ENV DEBIAN_FRONTEND=noninteractive
ENV HOME=/home/user
ENV GOPATH=/home/user/go
ENV GOCACHE=/home/user/go/.cache
ENV PATH=/home/user/.local/bin:/usr/local/go/bin:/home/user/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# ============================================================================
# Base System Setup (use default Kali CDN mirror - auto-routes to healthy mirrors)
# ============================================================================
RUN apt-get update && \
    apt-get install -y kali-archive-keyring sudo && \
    apt-get update && \
    apt-get upgrade -y && \
    apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# ============================================================================
# Core System Packages
# ============================================================================
RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    # Essential utilities
    curl \
    wget \
    git \
    ca-certificates \
    gnupg2 \
    xz-utils \
    unzip \
    jq \
    tree \
    perl \
    sudo \
    # Build tools
    build-essential \
    gcc \
    g++ \
    make \
    cmake \
    pkg-config \
    binutils \
    # Python stack
    python3 \
    python3-venv \
    python3-pip \
    python3-dev \
    python-is-python3 \
    libffi-dev \
    libxml2-dev \
    libxslt1-dev \
    zlib1g-dev \
    libglib2.0-dev \
    # Ruby stack
    ruby-full \
    ruby-dev \
    libnet-ssleay-perl \
    libio-socket-ssl-perl \
    libcrypt-ssleay-perl \
    libssl-dev \
    # Network utilities
    iputils-ping \
    dnsutils \
    iproute2 \
    net-tools \
    whois \
    traceroute \
    netcat-traditional \
    tcpdump \
    # Search tools
    ripgrep \
    # Text editors
    vim \
    nano \
    less \
    # Network scanning & enumeration (from Kali repos - pre-compiled!)
    nmap \
    naabu \
    nikto \
    whatweb \
    wafw00f \
    # Web vulnerability scanners
    sqlmap \
    wapiti \
    wpscan \
    # DNS/subdomain enumeration
    subfinder \
    dnsrecon \
    dnsenum \
    # Web fuzzing & discovery
    ffuf \
    arjun \
    gobuster \
    dirsearch \
    # SMB/NetBIOS tools
    smbclient \
    smbmap \
    nbtscan \
    python3-impacket \
    enum4linux \
    # Network discovery
    hping3 \
    arp-scan \
    # Utilities
    socat \
    proxychains4 \
    seclists \
    hashid \
    libimage-exiftool-perl \
    cewl \
    # SSL/TLS testing
    testssl.sh \
    # Web crawling & recon
    gospider \
    nuclei \
    # Authentication/bruteforce
    hydra \
    # Programming languages
    golang \
    nodejs \
    npm \
    tmux \
    chromium \
    fonts-liberation \
    fonts-noto-cjk \
    # Forensics
    binwalk \
    foremost \
    # Document conversion
    pandoc \
    poppler-utils \
    # Web application security scanner
    zaproxy \
    && apt-get clean && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

# Repair the system and Python decoders before later tools download content.
COPY install_brotli.sh /tmp/install_brotli.sh
RUN sh /tmp/install_brotli.sh && rm /tmp/install_brotli.sh

# Kali can lag emergency trust-store/runtime releases. Verify the official
# Debian, Node.js and Go release checksums before installing these fixed builds.
# Debian's mirrors drop superseded versions, so fetch the pinned package from
# the permanent snapshot archive.
RUN set -eux; \
    curl --fail --silent --show-error --location --retry 3 \
      https://snapshot.debian.org/archive/debian/20261020T202723Z/pool/main/c/ca-certificates/ca-certificates_20260816+nmu1_all.deb \
      -o /tmp/ca-certificates.deb; \
    echo '14a35850411e3a26ac4802638ccafe437dae4c79a1d10b3a264d1a404a286305 */tmp/ca-certificates.deb' | sha256sum -c -; \
    dpkg -i /tmp/ca-certificates.deb; \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' ca-certificates)" ge 20260816+nmu1; \
    update-ca-certificates --fresh; \
    rm /tmp/ca-certificates.deb

RUN set -eux; \
    case "$(dpkg --print-architecture)" in \
      amd64) node_arch=x64; node_sha=6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6; go_arch=amd64; go_sha=65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40 ;; \
      arm64) node_arch=arm64; node_sha=dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e; go_arch=arm64; go_sha=a06e99309dbcbdca1a8ccd2282c3ee146e55930886e26b4f1193269587165f49 ;; \
      *) echo 'Unsupported sandbox architecture' >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --retry 3 \
      "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-${node_arch}.tar.xz" -o /tmp/node.tar.xz; \
    echo "${node_sha} */tmp/node.tar.xz" | sha256sum -c -; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    curl --fail --silent --show-error --location --retry 3 \
      "https://go.dev/dl/go1.27.3.linux-${go_arch}.tar.gz" -o /tmp/go.tar.gz; \
    echo "${go_sha} */tmp/go.tar.gz" | sha256sum -c -; \
    rm -rf /usr/local/go; \
    tar -xzf /tmp/go.tar.gz -C /usr/local; \
    ln -sf /usr/local/bin/node /usr/bin/node; \
    ln -sf /usr/local/bin/node /usr/bin/nodejs; \
    for go_bin in /usr/bin/go /usr/lib/go-*/bin/go; do \
      if [ -e "$go_bin" ]; then ln -sf /usr/local/go/bin/go "$go_bin"; fi; \
    done; \
    test "$(node --version)" = v24.22.1; \
    test "$(go env GOVERSION)" = go1.27.3; \
    rm /tmp/node.tar.xz /tmp/go.tar.gz

# Old pip can retain compromised roots in its vendored CA bundle. Download
# both wheels with curl, verify PyPI's release hashes before any installation,
# then install offline while preserving the dpkg-owned Python packages.
RUN set -eux; \
    bootstrap_dir="$(mktemp -d)"; \
    trap 'rm -rf "$bootstrap_dir"' EXIT; \
    curl --fail --silent --show-error --location --retry 3 \
      https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl \
      -o "$bootstrap_dir/pip-26.2.2-py3-none-any.whl"; \
    curl --fail --silent --show-error --location --retry 3 \
      https://files.pythonhosted.org/packages/c4/51/29046e48f693c54e5b7412216d447a1d8362c9653148d98c02cdf65fa733/certifi-2026.10.19-py3-none-any.whl \
      -o "$bootstrap_dir/certifi-2026.10.19-py3-none-any.whl"; \
    echo "fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70  $bootstrap_dir/pip-26.2.2-py3-none-any.whl" | sha256sum -c -; \
    echo "42d35340cc5b9ba78e818ddbff0c5b1c2b779de448a340fd1b989f5fa8670e1b  $bootstrap_dir/certifi-2026.10.19-py3-none-any.whl" | sha256sum -c -; \
    python3 -m pip install --break-system-packages --no-cache-dir \
      --ignore-installed --no-index --no-deps --disable-pip-version-check \
      "$bootstrap_dir/pip-26.2.2-py3-none-any.whl" \
      "$bootstrap_dir/certifi-2026.10.19-py3-none-any.whl"

# ============================================================================
# WhatWeb Ruby Library Symlink Fix
# ============================================================================
RUN set -eux; \
    if command -v whatweb >/dev/null 2>&1; then \
      mkdir -p /usr/bin/lib; \
      if ls /usr/lib/ruby/vendor_ruby/*.rb >/dev/null 2>&1; then \
        ln -sf /usr/lib/ruby/vendor_ruby/*.rb /usr/bin/lib/; \
      fi; \
    fi

# ============================================================================
# User Setup
# ============================================================================
# Avoid escaped newline sequences in generated files: E2B's Dockerfile parser
# removes the backslash from RUN arguments.
RUN set -eux; \
    if ! id -u user >/dev/null 2>&1; then \
      useradd --create-home --shell /bin/bash user; \
    fi; \
    usermod -aG sudo user; \
    install -d -m 0755 /etc/sudoers.d /home/user/upload /home/user/go; \
    echo 'user ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/hackerai-user; \
    chmod 0440 /etc/sudoers.d/hackerai-user; \
    user_group="$(id -gn user)"; \
    chown -R "user:${user_group}" /home/user

WORKDIR /home/user

# Ensure login shells, including E2B's Dockerfile builder shell, keep system
# binary directories after adding user-local and Go bin paths.
RUN echo 'export PATH=/home/user/.local/bin:/usr/local/go/bin:/home/user/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    > /etc/profile.d/00-hackerai-path.sh && chmod 644 /etc/profile.d/00-hackerai-path.sh

# ============================================================================
# Python Packages for Document Generation & Security Tools
# ============================================================================
RUN pip3 install --break-system-packages --no-cache-dir \
    reportlab \
    python-docx \
    openpyxl \
    python-pptx \
    pandas \
    pypandoc \
    odfpy

# Additional security-focused Python packages
# Kali's python3-rich package may be newer than httpx[cli]'s rich<14
# requirement, and pip cannot uninstall dpkg-owned packages without RECORD
# metadata. Install a pip-managed compatible rich first so httpx[cli] resolves
# against /usr/local without touching the distro package.
RUN pip3 install --break-system-packages --no-cache-dir --ignore-installed 'rich<14,>=10' && \
    pip3 install --break-system-packages --no-cache-dir requests aiohttp jinja2 'httpx[cli]' ratelimit pycryptodomex

# ============================================================================
# Git-based Security Tools
# ============================================================================
RUN set -eux; \
    # JWT analysis tool
    git clone https://github.com/ticarpi/jwt_tool.git /opt/jwt_tool || true && \
    if [ -f /opt/jwt_tool/jwt_tool.py ]; then chmod +x /opt/jwt_tool/jwt_tool.py; fi && \
    # Git repository dumper
    git clone https://github.com/internetwache/GitTools.git /opt/gittools && \
    # A dumped .git/config is target-controlled and git acts on its settings.
    # Keep it as evidence beside the repo instead of leaving it live. The grep
    # fails the build if upstream changes the patched line.
    sed -i 's|^ *local target="\$BASEGITDIR\$objname"$|&; if [ "$objname" = "config" ]; then target="${target}.untrusted"; fi|' /opt/gittools/Dumper/gitdumper.sh && \
    grep -q 'target="${target}.untrusted"' /opt/gittools/Dumper/gitdumper.sh && \
    chmod +x /opt/gittools/Dumper/gitdumper.sh /opt/gittools/Extractor/extractor.sh && \
    ln -sf /opt/gittools/Dumper/gitdumper.sh /usr/local/bin/gitdumper && \
    ln -sf /opt/gittools/Extractor/extractor.sh /usr/local/bin/gitextractor

# ============================================================================
# Binary Downloads (Platform-aware)
# ============================================================================
COPY install_trivy.sh /tmp/install_trivy.sh
RUN sh /tmp/install_trivy.sh && rm /tmp/install_trivy.sh

RUN set -eux; \
    # Secret scanning tool
    curl -sSfL https://raw.githubusercontent.com/trufflesecurity/trufflehog/main/scripts/install.sh | sh -s -- -b /usr/local/bin && \
    # httpx with proper architecture detection
    arch=$(uname -m); \
    if [ "$arch" = "x86_64" ]; then platform="linux_amd64"; \
    elif [ "$arch" = "aarch64" ] || [ "$arch" = "arm64" ]; then platform="linux_arm64"; \
    else platform="linux_amd64"; fi; \
    HTTPX_URL=$(curl -s https://api.github.com/repos/projectdiscovery/httpx/releases/latest \
      | grep "browser_download_url" | cut -d '"' -f4 \
      | grep "${platform}.zip$" | head -n1); \
    test -n "$HTTPX_URL"; \
    echo "Fetching httpx: $HTTPX_URL"; \
    wget -qO /tmp/httpx.zip "$HTTPX_URL"; \
    mkdir -p /tmp/httpx_extracted; \
    unzip -q /tmp/httpx.zip -d /tmp/httpx_extracted; \
    httpx_bin=$(find /tmp/httpx_extracted -type f -name httpx | head -n1); \
    test -n "$httpx_bin"; \
    mv "$httpx_bin" /usr/local/bin/httpx; \
    chmod +x /usr/local/bin/httpx; \
    rm -rf /tmp/httpx_extracted /tmp/httpx.zip; \
    # Use a pinned ProjectDiscovery release and verify its published checksum.
    KATANA_VERSION="1.7.0"; \
    KATANA_ARCHIVE="katana_${KATANA_VERSION}_${platform}.zip"; \
    KATANA_BASE_URL="https://github.com/projectdiscovery/katana/releases/download/v${KATANA_VERSION}"; \
    echo "Fetching katana ${KATANA_VERSION} for ${platform}"; \
    wget -qO "/tmp/${KATANA_ARCHIVE}" "${KATANA_BASE_URL}/${KATANA_ARCHIVE}"; \
    wget -qO /tmp/katana-checksums.txt "${KATANA_BASE_URL}/katana-${KATANA_VERSION}-checksums.txt"; \
    grep "  ${KATANA_ARCHIVE}$" /tmp/katana-checksums.txt > /tmp/katana-checksum.txt; \
    (cd /tmp && sha256sum -c katana-checksum.txt); \
    mkdir -p /tmp/katana_extracted; \
    unzip -q "/tmp/${KATANA_ARCHIVE}" -d /tmp/katana_extracted; \
    katana_bin=$(find /tmp/katana_extracted -type f -name katana | head -n1); \
    test -n "$katana_bin"; \
    mv "$katana_bin" /usr/local/bin/katana; \
    chmod +x /usr/local/bin/katana; \
    rm -rf /tmp/katana_extracted "/tmp/${KATANA_ARCHIVE}" /tmp/katana-checksums.txt /tmp/katana-checksum.txt

# ============================================================================
# Create Wrapper Scripts for Python Tools
# ============================================================================
RUN set -eux; \
    # JWT Tool wrapper
    ([ -f /opt/jwt_tool/jwt_tool.py ] && \
      { \
        echo '#!/bin/bash'; \
        echo 'exec python3 /opt/jwt_tool/jwt_tool.py "$@"'; \
      } > /usr/local/bin/jwt-tool && \
      chmod +x /usr/local/bin/jwt-tool) || true

# ============================================================================
# Browser Automation
# ============================================================================
ENV AGENT_BROWSER_EXECUTABLE_PATH=/usr/bin/chromium
ENV AGENT_BROWSER_USER_AGENT="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
ENV AGENT_BROWSER_ARGS="--disable-blink-features=AutomationControlled,--no-first-run,--no-default-browser-check,--disable-dev-shm-usage,--no-sandbox,--lang=en-US"
ENV AGENT_BROWSER_SCREENSHOT_DIR=/home/user/agent-browser-screenshots
# Reclaim idle Chromium daemons after 6 minutes when no human handoff keepalive
# is running so unclosed browsers do not sit in RAM or bloat pause snapshots.
ENV AGENT_BROWSER_IDLE_TIMEOUT_MS=360000

RUN npm install -g --cache /tmp/npm-cache agent-browser@0.39.3 && \
    rm -rf /tmp/npm-cache && \
    mkdir -p /home/user/agent-browser-screenshots && \
    chown -R user:user /home/user/agent-browser-screenshots && \
    agent-browser doctor --offline --quick

# ============================================================================
# Go-based Security Tools
# ============================================================================
RUN set -eux; \
    go_install_with_retry() { \
      package="$1"; \
      attempt=1; \
      while ! GODEBUG=http2client=0 go install "$package"; do \
        if [ "$attempt" -ge 3 ]; then return 1; fi; \
        sleep $((attempt * 5)); \
        attempt=$((attempt + 1)); \
      done; \
    }; \
    go_install_with_retry github.com/projectdiscovery/interactsh/cmd/interactsh-client@latest && \
    go clean -cache -modcache && \
    rm -rf "$GOCACHE" "$GOPATH/pkg/mod" && \
    go_install_with_retry github.com/projectdiscovery/cvemap/cmd/cvemap@latest && \
    go clean -cache -modcache && \
    rm -rf "$GOCACHE" "$GOPATH/pkg/mod"

# ============================================================================
# TestSSL Symlink - Allow access via both 'testssl' and 'testssl.sh'
# ============================================================================
RUN set -eux; \
    if command -v testssl >/dev/null 2>&1; then \
      ln -sf $(which testssl) /usr/local/bin/testssl.sh; \
    fi

# ============================================================================
# Update Nuclei Templates
# ============================================================================
RUN nuclei -update-templates

# ============================================================================
# Tool Validation
# ============================================================================
RUN set -eux; \
    echo "=== Starting tool validation ===" && \
    test -z "$(find /var/lib/apt/lists -mindepth 1 -print -quit)" && \
    test -z "$(find /var/cache/apt/archives -mindepth 1 -print -quit)" && \
    test ! -e /home/user/.cache/pip && \
    test ! -e /tmp/npm-cache && \
    test ! -e "$GOCACHE" && \
    test ! -e "$GOPATH/pkg/mod" && \
    visudo -cf /etc/sudoers.d/hackerai-user && \
    echo "✓ sudoers" && \
    grep -Fx 'export PATH=/home/user/.local/bin:/usr/local/go/bin:/home/user/go/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' /etc/profile.d/00-hackerai-path.sh && \
    echo "✓ login shell PATH" && \
    test -d /usr/share/seclists && \
    echo "✓ SecLists installed" && \
    which nmap && echo "✓ nmap" && \
    which naabu && echo "✓ naabu" && \
    which nikto && echo "✓ nikto" && \
    which whatweb && echo "✓ whatweb" && \
    which wafw00f && echo "✓ wafw00f" && \
    which sqlmap && echo "✓ sqlmap" && \
    which wapiti && echo "✓ wapiti" && \
    which wpscan && echo "✓ wpscan" && \
    which subfinder && echo "✓ subfinder" && \
    which dnsrecon && echo "✓ dnsrecon" && \
    which dnsenum && echo "✓ dnsenum" && \
    which whois && echo "✓ whois" && \
    which ffuf && echo "✓ ffuf" && \
    which arjun && echo "✓ arjun" && \
    which gobuster && echo "✓ gobuster" && \
    which dirsearch && echo "✓ dirsearch" && \
    which testssl && echo "✓ testssl" && \
    which testssl.sh && echo "✓ testssl.sh" && \
    which nuclei && echo "✓ nuclei" && \
    which hydra && echo "✓ hydra" && \
    which smbclient && echo "✓ smbclient" && \
    which smbmap && echo "✓ smbmap" && \
    which nbtscan && echo "✓ nbtscan" && \
    which enum4linux && echo "✓ enum4linux" && \
    which arp-scan && echo "✓ arp-scan" && \
    which gospider && echo "✓ gospider" && \
    which interactsh-client && echo "✓ interactsh-client" && \
    which katana && echo "✓ katana" && \
    which cvemap && echo "✓ cvemap" && \
    which jwt-tool && jwt-tool -h >/dev/null && echo "✓ jwt_tool" && \
    which gitdumper && echo "✓ gitdumper" && \
    which trufflehog && echo "✓ trufflehog" && \
    which trivy && echo "✓ trivy" && \
    which zaproxy && echo "✓ zaproxy" && \
    which httpx && echo "✓ httpx" && \
    which chromium && echo "✓ chromium" && \
    which agent-browser && echo "✓ agent-browser" && \
    which rg && echo "✓ ripgrep" && \
    which go && echo "✓ go" && \
    which python3 && echo "✓ python3" && \
    which node && echo "✓ node" && \
    which ruby && echo "✓ ruby" && \
    which tmux && echo "✓ tmux" && \
    python3 -c "import reportlab; print('✓ reportlab')" && \
    python3 -c "import docx; print('✓ python-docx')" && \
    python3 -c "import openpyxl; print('✓ openpyxl')" && \
    python3 -c "import pptx; print('✓ python-pptx')" && \
    python3 -c "import pandas; print('✓ pandas')" && \
    python3 -c "import odf; print('✓ odfpy')" && \
    python3 -c "import requests; print('✓ requests')" && \
    echo "=== Version Information ===" && \
    nmap --version | head -n1 && \
    python3 --version && \
    go version && \
    node --version && \
    ruby --version && \
    echo "=== All critical tools validated successfully ==="

# ============================================================================
# Temporary Storage
# ============================================================================
# systemd mounts /tmp and /dev/shm as RAM-backed filesystems of half the memory
# each. Their files are memory no process owns, so the kernel cannot free it by
# killing anything: filling both leaves the guest agent unresponsive and the
# workspace resumable only through a cold reboot. Keep /tmp on the root disk
# and bound /dev/shm. Both apply where systemd boots the image (E2B); a plain
# Docker container ignores them. /dev/shm must stay memory-backed: the managed
# browser keeps its private session files there.
RUN set -eux; \
    mkdir -p /etc/systemd/system; \
    ln -sf /dev/null /etc/systemd/system/tmp.mount; \
    echo 'tmpfs /dev/shm tmpfs rw,nosuid,nodev,size=512M 0 0' >> /etc/fstab; \
    test "$(stat -c %a /tmp)" = 1777

# ============================================================================
# Final Cleanup & Permissions
# ============================================================================
COPY verify_trust.py test_go_trust.py verify_trust_go_test.go /usr/local/lib/hackerai/
COPY verify_brotli.py /usr/local/lib/hackerai/
# Check the active decoders again after pip and tool installers can shadow them.
RUN python3 -B /usr/local/lib/hackerai/verify_brotli.py
# E2B dereferences certificate symlinks into its boot seed. Remove materialized
# copies of the distrusted roots, refresh the store and seed, then test TLS.
RUN python3 -B /usr/local/lib/hackerai/test_go_trust.py && \
    python3 /usr/local/lib/hackerai/verify_trust.py --refresh-system-trust && \
    rm /usr/local/lib/hackerai/test_go_trust.py /usr/local/lib/hackerai/verify_trust_go_test.go

RUN apt-get clean && \
    rm -rf /var/lib/apt/lists/* /tmp/* /var/tmp/* /var/cache/apt/archives/* && \
    chown -R user:user /home/user

# Default shell
SHELL ["/bin/bash", "-c"]
