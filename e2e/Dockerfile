FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS rust
WORKDIR /src
ENV CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ crates/
COPY src-tauri/ src-tauri/
COPY e2e/bridge.rs e2e/
# Cargo compares source mtimes. A shared BuildKit target can contain newer files from a different worktree.
RUN --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,target=/src/target,sharing=locked \
    find crates src-tauri e2e -type f -exec touch {} + && \
    cargo build --locked -p mypass-host --bin mypass-host && \
    cargo build --locked -p mypass-bridge --example browser-lab && \
    cargo clippy --locked -p mypass-bridge --example browser-lab -- -D warnings && \
    install -D target/debug/mypass-host /artifacts/mypass-host && \
    install -D target/debug/examples/browser-lab /artifacts/browser-lab

FROM mcr.microsoft.com/playwright:v1.58.2-noble@sha256:6446946a1d9fd62d9ae501312a2d76a43ee688542b21622056a372959b65d63d
WORKDIR /lab
COPY e2e/package.json e2e/package-lock.json ./
RUN npm ci --omit=optional --ignore-scripts --no-audit --no-fund
COPY --from=rust /artifacts/ /lab/bin/
COPY extension/ /lab/extension/
COPY e2e/*.mjs e2e/keypress.py /lab/
ENV HOME=/tmp/lab XDG_CONFIG_HOME=/tmp/lab/.config XDG_CACHE_HOME=/tmp/lab/.cache
ENTRYPOINT ["xvfb-run", "-a", "-s", "-screen 0 1280x900x24", "node", "/lab/run.mjs"]
