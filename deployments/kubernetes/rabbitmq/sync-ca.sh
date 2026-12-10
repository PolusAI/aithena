#!/usr/bin/env bash
# Copy the internal CA certificate (public part only) into ConfigMap
# `aithena-internal-ca` (key ca.crt) in each namespace given as an argument.
# Idempotent. Usage: ./sync-ca.sh box clinical-aithena
set -euo pipefail
K="${KUBECTL:-microk8s kubectl}"
[ $# -ge 1 ] || { echo "usage: $0 <namespace>..." >&2; exit 2; }
ca="$($K -n cert-manager get secret aithena-internal-ca -o jsonpath='{.data.ca\.crt}' | base64 -d)"
[ -n "$ca" ] || { echo "CA secret cert-manager/aithena-internal-ca not ready" >&2; exit 1; }
for ns in "$@"; do
  $K -n "$ns" create configmap aithena-internal-ca --from-literal=ca.crt="$ca" \
    --dry-run=client -o yaml | $K apply -f -
done
