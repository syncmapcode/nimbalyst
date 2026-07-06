# The dev image for this repo: toolchain only — the code arrives via the
# worktree mount at runtime, so there is usually nothing to COPY. ws derives
# the image name from this file's content, so there is no tag to manage: edit
# it and the next `ws up` rebuilds. Add your toolchain (compilers,
# runtimes, linters) below.
FROM docker.io/library/debian:trixie-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
       procps xz-utils python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

# Node LTS from nodejs.org (distro nodejs is too old for this repo's
# toolchain; python3/make/g++ above cover native-module builds like
# better-sqlite3). NOTE: with the current virtiofs share bug, run `npm ci`
# on the HOST, not in the VM - see nimbalyst-local/msb-virtiofs-crash-repro/.
RUN curl -fsSL https://nodejs.org/dist/v24.18.0/node-v24.18.0-linux-x64.tar.xz \
      -o /tmp/node.tar.xz \
    && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
    && rm /tmp/node.tar.xz \
    && node --version

# Claude Code CLI, for the built-in `ws claude`. No credentials are baked in:
# the OAuth token arrives at runtime from your environment. The installer
# runs the binary once, which seeds a half-initialized ~/.claude — wipe it so
# the image ships no stale config (ws seeds the real config per worktree).
RUN curl -fsSL https://claude.ai/install.sh | bash \
    && rm -rf /root/.claude /root/.claude.json
ENV PATH=/root/.local/bin:$PATH
