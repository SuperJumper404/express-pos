#!/bin/sh
set -eu

# Les PEM viennent du fichier .env déchiffré au déploiement.
if [ -n "${APPLE_WALLET_CERTIFICATE_BASE64:-}${APPLE_WALLET_KEY_BASE64:-}${APPLE_WALLET_WWDR_BASE64:-}" ]; then
  : "${APPLE_WALLET_CERTIFICATE_BASE64:?Certificat Apple Wallet manquant}"
  : "${APPLE_WALLET_KEY_BASE64:?Clé Apple Wallet manquante}"
  : "${APPLE_WALLET_WWDR_BASE64:?Certificat WWDR manquant}"
  wallet_cert_dir=$(umask 077 && mktemp -d)
  export APPLE_WALLET_CERTIFICATE_PATH="$wallet_cert_dir/certificate.pem"
  export APPLE_WALLET_KEY_PATH="$wallet_cert_dir/key.pem"
  export APPLE_WALLET_WWDR_PATH="$wallet_cert_dir/wwdr.pem"
  (
    umask 077
    printf '%s' "$APPLE_WALLET_CERTIFICATE_BASE64" | base64 -d > "$APPLE_WALLET_CERTIFICATE_PATH"
    printf '%s' "$APPLE_WALLET_KEY_BASE64" | base64 -d > "$APPLE_WALLET_KEY_PATH"
    printf '%s' "$APPLE_WALLET_WWDR_BASE64" | base64 -d > "$APPLE_WALLET_WWDR_PATH"
  )
  unset APPLE_WALLET_CERTIFICATE_BASE64 APPLE_WALLET_KEY_BASE64 APPLE_WALLET_WWDR_BASE64
fi

if [ -n "${GOOGLE_WALLET_PRIVATE_KEY_BASE64:-}" ]; then
  google_wallet_dir=$(umask 077 && mktemp -d)
  export GOOGLE_WALLET_PRIVATE_KEY_PATH="$google_wallet_dir/key.pem"
  (umask 077 && printf '%s' "$GOOGLE_WALLET_PRIVATE_KEY_BASE64" | base64 -d > "$GOOGLE_WALLET_PRIVATE_KEY_PATH")
  unset GOOGLE_WALLET_PRIVATE_KEY_BASE64
fi

exec docker-entrypoint.sh "$@"
