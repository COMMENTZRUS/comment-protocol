# Self-hosted Railway RISC Zero Prover for Comment Protocol (Option 2A)
# Mirrors panorama-risc0-prover: builds both the embedded RISC Zero guest host binary
# (`comment-protocol-host-prover`) and the Axum HTTP server (`comment-protocol-risc0-prover`)
# in a single hardened multi-stage image.
#
# Railway deploy:
#   Root Directory = contracts/zk-tally
#   Dockerfile Path = Dockerfile (auto-detected via railway.toml)
FROM rust:1-bookworm AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    clang llvm lld git pkg-config libssl-dev curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

ENV RISC0_HOME=/root/.risc0
ENV PATH="/root/.risc0/bin:/root/.cargo/bin:${PATH}"

# Version-pinned rzup + RISC Zero toolchain (identical to panorama-risc0-prover)
ARG RZUP_VERSION=0.6.0
ARG RISC0_VERSION=3.1.0
RUN cargo install --locked rzup --version "${RZUP_VERSION}" \
  && rzup install cargo-risczero "${RISC0_VERSION}" \
  && rzup install r0vm "${RISC0_VERSION}" \
  && rzup install rust

WORKDIR /build/zk-tally
COPY Cargo.toml Cargo.lock ./
COPY src ./src
COPY methods ./methods
COPY host-prover ./host-prover
COPY prover-server ./prover-server

# 1. Build RISC Zero host prover + compiled zkVM guest ELF
# Uses `--locked` automatically whenever `Cargo.lock` is committed alongside `host-prover`.
WORKDIR /build/zk-tally/host-prover
RUN if [ -f Cargo.lock ]; then cargo build --release --locked; else cargo build --release; fi

# 2. Build Axum HTTP prover server (`prover-server/Cargo.lock` is committed; enforce `--locked`)
WORKDIR /build/zk-tally/prover-server
RUN cargo build --release --locked

FROM debian:bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --no-create-home --uid 10001 appuser

COPY --from=builder /build/zk-tally/host-prover/target/release/comment-protocol-host-prover /usr/local/bin/comment-protocol-host-prover
COPY --from=builder /build/zk-tally/prover-server/target/release/comment-protocol-risc0-prover /usr/local/bin/comment-protocol-risc0-prover

# Persist compiled guest IMAGE_ID so prover-server never falls back to a dev placeholder
RUN mkdir -p /etc/comment-protocol \
  && comment-protocol-host-prover --print-image-id > /etc/comment-protocol/guest-image-id \
  && echo "COMMENT_PROTOCOL_GUEST_IMAGE_ID=$(cat /etc/comment-protocol/guest-image-id)" \
  && chown -R appuser:appuser /etc/comment-protocol

ENV NODE_ENV=production
ENV PORT=4020
ENV RISC0_PROVING_MODE=exec
ENV RISC0_PROOF_MODE=stark
ENV RISC0_PROVER_CMD=/usr/local/bin/comment-protocol-host-prover
ENV RISC0_PROVER_CONCURRENCY=1
ENV RISC0_VERIFY_CONCURRENCY=2
ENV RISC0_PROVER_TIMEOUT_SECS=300
EXPOSE 4020

USER appuser

CMD ["comment-protocol-risc0-prover"]
