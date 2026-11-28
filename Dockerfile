FROM node:20-alpine

RUN apk add --no-cache openssl
COPY scripts/docker-wallet-entrypoint.sh /usr/local/bin/docker-wallet-entrypoint
ENTRYPOINT ["/bin/sh", "/usr/local/bin/docker-wallet-entrypoint"]
CMD ["node"]
