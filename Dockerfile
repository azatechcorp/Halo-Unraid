# ---- build the web app -----------------------------------------------------
FROM node:22-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY . .
RUN npm run build

# ---- docker CLI + compose/buildx plugin binaries ---------------------------
FROM docker:29-cli AS docker-cli

# ---- trivy CLI binary (container image vulnerability scanning) -------------
FROM aquasec/trivy:0.77.0 AS trivy-cli

# ---- server runtime dependency (ssh2 for Unraid host terminal) -------------
FROM node:22-trixie-slim AS server-deps
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund --ignore-scripts \
    && node -e "const fs=require('fs'),p=require('./package-lock.json');const keep=new Set();const walk=(n)=>{if(keep.has(n))return;keep.add(n);const pkg=p.packages['node_modules/'+n];for(const d of Object.keys(pkg?.dependencies||{}))walk(d);};walk('ssh2');for(const e of fs.readdirSync('node_modules')){if(e.startsWith('@')){for(const s of fs.readdirSync('node_modules/'+e)){if(!keep.has(e+'/'+s))fs.rmSync('node_modules/'+e+'/'+s,{recursive:true,force:true});}if(fs.readdirSync('node_modules/'+e).length===0)fs.rmdirSync('node_modules/'+e);}else if(!keep.has(e)&&e!=='.package-lock.json'){fs.rmSync('node_modules/'+e,{recursive:true,force:true});}}"

# ---- runtime: Node server + ssh2 (Debian glibc for NVIDIA runtime) ---------
FROM node:22-trixie-slim
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tini git ca-certificates \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* \
       /usr/local/lib/node_modules/npm \
       /usr/local/lib/node_modules/corepack \
       /usr/local/bin/npm \
       /usr/local/bin/npx \
       /usr/local/bin/corepack \
       /usr/local/bin/yarn \
       /usr/local/bin/yarnpkg \
       /opt/yarn-v*
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/ /usr/local/lib/docker/cli-plugins/
COPY --from=trivy-cli /usr/local/bin/trivy /usr/local/bin/trivy
RUN node --version && docker --version && docker compose version && docker buildx version && trivy --version
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=server-deps /srv/node_modules ./node_modules
COPY server ./server
COPY package.json ./
ENV NODE_ENV=production PORT=8080 CONFIG_DIR=/config TRIVY_CACHE_DIR=/config/trivy-cache \
    HOST_PROC=/host/proc HOST_SYS=/host/sys EMHTTP_DIR=/host/emhttp BOOT_CONFIG=/host/boot-config \
    SYSLOG_FILE=/host/log/syslog LIBVIRT_DIR=/host/libvirt/qemu BACKUP_ROOTS=/mnt
LABEL org.opencontainers.image.title="Halo" \
      org.opencontainers.image.description="Modern, hardened web control surface for Unraid" \
      org.opencontainers.image.url="https://github.com/azatechcorp/Halo-Unraid" \
      org.opencontainers.image.source="https://github.com/azatechcorp/Halo-Unraid" \
      org.opencontainers.image.documentation="https://github.com/azatechcorp/Halo-Unraid#readme" \
      org.opencontainers.image.licenses="MIT"
VOLUME /config
EXPOSE 8080
HEALTHCHECK --interval=120s --timeout=3s CMD node -e "require('http').get('http://127.0.0.1:8080/healthz',r=>process.exit(r.statusCode<400?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["tini", "--"]
CMD ["node", "server/index.mjs"]
