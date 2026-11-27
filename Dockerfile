# The backoffice web app: the static build behind Caddy, run unprivileged. The edge strips the
# `/concurro` base path and sends everything except `/api` and `/auth` here.
FROM node:26.13.1-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm test && npm run check && npm run build

FROM caddy:2.11.9@sha256:4851e54a46b206517c574821bb5cc67f170d2156041e9fbc4c9193b45e84a75b
# Port 8080 needs no bind capability, and a file capability stops the binary starting under
# `no-new-privileges`.
RUN setcap -r /usr/bin/caddy
COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/build /srv
USER 65532:65532
EXPOSE 8080
