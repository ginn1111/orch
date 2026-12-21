# Image for the hand-run integration check (gorch/bin/integration-check.js): every real tool it drives, pinned.
# Build and run it through the root compose.yaml; see gorch/USAGE.md -> Running it in Docker.
# The base already has git (2.39), curl and ca-certificates. Every other tool is a release download checked against its
# SHA-256, so the build needs no Debian mirror.
FROM node:20-bookworm

ARG TARGETARCH
ARG HERDR_VERSION=0.9.5
ARG PLANNOTATOR_VERSION=0.29.32
# omp stays at 19.6.1 although the maintainer's machine runs 19.8.6: the 19.8.6 release binaries could not be downloaded
# where this pin was reviewed, so their SHA-256 values could not be computed. To bump, set OMP_VERSION and refresh omp_sha
# for both architectures below.
ARG OMP_VERSION=19.6.1
# gh is intentionally pinned ahead of the maintainer's host (2.105.0); do not downgrade it to match.
ARG GH_VERSION=2.108.0

# fetch URL DEST SHA256: download one release binary and refuse it unless its checksum matches.
RUN set -eu; \
    fetch() { curl -fsSL --retry 5 --retry-all-errors --speed-limit 100000 --speed-time 30 "$1" -o "$2"; echo "$3  $2" | sha256sum -c -; chmod 0755 "$2"; }; \
    case "$TARGETARCH" in \
      amd64) herdr_arch=x86_64; arch=x64; \
             herdr_sha=14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d; \
             plannotator_sha=06b0fb9c14a4c85206897ba9b345fc305a5710e6bef2d5b8b1cab85dd452a9de; \
             omp_sha=ce184ced5af38482d20be7ae5dabe8080ef175e30c1befe7cd6667887bd255a3; \
             gh_sha=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;; \
      arm64) herdr_arch=aarch64; arch=arm64; \
             herdr_sha=17d7536f2da50859523680ef279dffcac8e4a235f4e46fe8da6c2ec44141897c; \
             plannotator_sha=624c555c730c5975e78d6cda83422ce11ecaa9644827e1dff1116a85b800dec5; \
             omp_sha=c0c5c4c24bbfb9134e600f4514e52ed91bd5e86d2f45cb225aeac5272dc544a7; \
             gh_sha=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    fetch "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" /tmp/gh.tar.gz "$gh_sha"; \
    tar -xzf /tmp/gh.tar.gz -C /tmp; mv "/tmp/gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" /usr/local/bin/gh; rm -rf /tmp/gh*; \
    fetch "https://github.com/herdrdev/herdr/releases/download/v${HERDR_VERSION}/herdr-linux-${herdr_arch}" /usr/local/bin/herdr "$herdr_sha"; \
    curl -fsSL --retry 5 --retry-all-errors --speed-limit 100000 --speed-time 30 \
      "https://github.com/backnotprop/plannotator/releases/download/v${PLANNOTATOR_VERSION}/plannotator-linux-${arch}.gz" \
      | gunzip > /usr/local/bin/plannotator; \
    echo "$plannotator_sha  /usr/local/bin/plannotator" | sha256sum -c -; chmod 0755 /usr/local/bin/plannotator; \
    fetch "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/omp-linux-${arch}" /usr/local/bin/omp "$omp_sha"

# CAO, as a uv tool, from its release tag.
COPY --from=ghcr.io/astral-sh/uv:0.14.0 /uv /uvx /usr/local/bin/
ARG CAO_VERSION=v2.5.5
RUN UV_TOOL_BIN_DIR=/usr/local/bin UV_TOOL_DIR=/opt/uv-tools UV_PYTHON_INSTALL_DIR=/opt/uv-python \
    uv tool install "git+https://github.com/awslabs/cli-agent-orchestrator.git@${CAO_VERSION}"

# The check and its agents commit in throwaway clones; the mounted checkout belongs to another user.
RUN git config --system user.name "ginflow integration check" \
 && git config --system user.email "integration-check@localhost" \
 && git config --system --add safe.directory '*'

ENV HOME=/root
WORKDIR /work
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
COPY tcp-relay.js /usr/local/lib/tcp-relay.js
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
