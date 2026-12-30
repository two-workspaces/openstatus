# The OpenStatus "Probe" service: database migrations, the Tinybird project deploy,
# the ingest server and the probe, plus the setup a self-hosted install otherwise
# does by hand (workspace limits, a private location, the status page domain, the
# health cron). The dashboard, status page and workflows run upstream's own images
# with a patched Node: Dockerfile.dashboard, Dockerfile.status, Dockerfile.workflows.
#
# upgrade: openstatusHQ/openstatus has no releases; its images are tagged by short
# commit. Bump OPENSTATUS_SHA (full) and OPENSTATUS_TAG (first 7) together, and
# OPENSTATUS_TAG in the three other Dockerfiles.
ARG OPENSTATUS_SHA=50fe8c5d86f4f68ba169b6adb95b041373db5c46
ARG OPENSTATUS_TAG=50fe8c5
# upgrade: the probe is published untagged-by-commit; pin the digest of :latest
ARG PROBE_IMAGE=ghcr.io/openstatushq/private-location@sha256:511ddf8e1e1c925422c351ea05159cab2c2352f66bcf4d0b3b963b985de9851d

# Only for its node binary, see below. Same Debian release as upstream's db-migrate image.
FROM node:26.15.1-trixie-slim AS node

FROM ghcr.io/openstatushq/openstatus-private-location:${OPENSTATUS_TAG} AS ingest
FROM ${PROBE_IMAGE} AS probe

FROM alpine:3.22 AS tinybird
ARG OPENSTATUS_SHA
RUN apk add --no-cache curl tar
COPY setup/tb-patch.sh /tb-patch.sh
RUN mkdir /src && curl -fsSL "https://codeload.github.com/openstatusHQ/openstatus/tar.gz/${OPENSTATUS_SHA}" \
      | tar -xz -C /src --strip-components=3 "openstatus-${OPENSTATUS_SHA}/packages/tinybird" \
    && cd /src && rm -rf src scripts node_modules *.json *.ts \
    && sh /tb-patch.sh /src

FROM ghcr.io/openstatushq/openstatus-db-migrate:${OPENSTATUS_TAG}
# Upstream's image has Node 26.8.1. Every Node 26 before 26.15.1 has a critical JSON.parse hole
# (CVE-2026-143945), so the official 26.15.1 binary replaces it. Drop this step and the node stage
# once upstream's db-migrate image has Node 26.15.1 or newer (`node --version` in it).
COPY --from=node /usr/local/bin/node /usr/local/bin/node
ENV NODE_VERSION=26.15.1
RUN test "$(node --version)" = "v$NODE_VERSION"
COPY --from=ingest /opt/bin/private-location /opt/bin/ingest
COPY --from=probe /opt/bin/private /opt/bin/probe
COPY --from=tinybird /src /opt/tinybird
COPY setup/start.mjs setup/tb-deploy.mjs /app/packages/db/railway/
ENTRYPOINT []
CMD ["node", "/app/packages/db/railway/start.mjs"]
