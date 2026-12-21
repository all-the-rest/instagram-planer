# syntax=docker/dockerfile:1
#
# Container image for the Instagram-Planer (#69).
#
# There is no compile step: Node >= 24 runs the TypeScript sources directly
# (type stripping), and tsconfig.json enforces erasable syntax only. The
# builder therefore installs the full dependency tree and typechecks; the
# runtime keeps the production dependencies and src/ only.
#
# Build from the repository root:
#   docker build -t instagram-planer:local .
#
# Run through ops/docker/docker-compose.yml. serve binds 127.0.0.1 by default;
# reach the container over host networking (see docs/deployment.md). With
# IGPLAN_UNIX_SOCKET it listens on a Unix socket instead (for a proxy in a
# bridge network) and the TCP port below is ignored.

FROM node:24-bookworm-slim AS builder
WORKDIR /app

# Explicit pnpm version instead of corepack: the Node image's corepack state
# must not decide which pnpm resolves the lockfile.
RUN npm install --global pnpm@12 --no-fund --no-audit

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN pnpm typecheck

# Keep only dependencies the runtime needs (no TypeScript, test tooling or
# Playwright browser download).
RUN pnpm prune --prod

FROM node:24-bookworm-slim AS runtime

ENV NODE_ENV=production \
    IGPLAN_PORT=8091 \
    HOME=/home/igplan

WORKDIR /app

# Fixed non-root identity: the bind-mounted data directory and the token key
# file on the host must be owned by this uid/gid (docs/deployment.md).
RUN groupadd --system --gid 10001 igplan \
 && useradd --system --uid 10001 --gid igplan --home-dir /home/igplan --create-home --shell /usr/sbin/nologin igplan

COPY --from=builder --chown=root:root /app/package.json ./
COPY --from=builder --chown=root:root /app/node_modules ./node_modules
COPY --from=builder --chown=root:root /app/src ./src

USER 10001:10001
# serve listens on 8091, not on the OAuth callback default 8090: the UI login
# binds 127.0.0.1:8090 for its callback and would otherwise hit EADDRINUSE.
EXPOSE 8091

# /api/health answers on loopback or the Unix socket without a session. In
# host-network mode the TCP check is the same loopback the proxy and the
# operator reach. The port must be a fixed positive number: with an
# OS-assigned port (unset/empty) or 0 this process cannot know where serve
# listens, so the check fails instead of probing the wrong port. When
# IGPLAN_UNIX_SOCKET is set the check probes the socket (fetch cannot) and
# ignores the port, exactly like serve.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const s=process.env.IGPLAN_UNIX_SOCKET; if(s){const r=require('node:http').request({socketPath:s,path:'/api/health',headers:{host:'127.0.0.1'}},res=>{res.resume();process.exit(res.statusCode===200?0:1)}); r.on('error',()=>process.exit(1)); r.end()} else {const p=Number(process.env.IGPLAN_PORT); if(!Number.isInteger(p)||p<=0||p>65535) process.exit(1); fetch('http://127.0.0.1:'+p+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))}"

ENTRYPOINT ["node", "src/cli.ts"]
# /data is the bind mount from ops/docker/docker-compose.yml.
CMD ["serve", "--data-dir", "/data"]
