#!/usr/bin/env python3
"""Create/refresh the RabbitMQ credential Secrets for box/rabbitmq and its clients.

Source of truth: Secret box/rabbitmq-users (one key per RabbitMQ user -> plaintext
password). If it does not exist, every password is generated and the Secret is
created. Re-running never rotates an existing password; to rotate one, delete its
key from box/rabbitmq-users, re-run, then restart rabbitmq and that client.

Derived Secrets (all applied via `kubectl apply -f -` on stdin, never argv/disk):
  box/rabbitmq-definitions            definitions.json (salted SHA-256 hashes only)
  box/ask-aithena-agent-rabbitmq      RABBITMQ_URL
  box/ask-aithena-app-rabbitmq        STOMP_LOGIN, STOMP_PASSCODE
  clinical-aithena/clinical-aithena-api-rabbitmq   RABBITMQ_URL

Usage: python3 rabbitmq_secrets.py [--include-guest]
  --include-guest  keep guest/guest (administrator) in definitions; migration only.
Env: KUBECTL (default "microk8s kubectl").
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import secrets
import shlex
import string
import subprocess
import sys

NAMESPACE = "box"
USERS_SECRET = "rabbitmq-users"
DEFINITIONS_SECRET = "rabbitmq-definitions"
CA_FILE = "/etc/aithena-ca/ca.crt"
HASHING_ALGORITHM = "rabbit_password_hashing_sha256"
MANAGED_BY = {"app.kubernetes.io/managed-by": "rabbitmq_secrets.py"}

USERS: dict[str, dict] = {
    "admin": {
        "tags": ["administrator"],
        "configure": ".*", "write": ".*", "read": ".*",
    },
    "ask-aithena-agent": {
        "tags": [],
        "configure": r"^(ask-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+)$",
        "write": r"^(ask-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+|amq\.default)$",
        "read": r"^(ask-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+)$",
    },
    "clinical-aithena": {
        "tags": [],
        "configure": r"^(clinical-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+)$",
        "write": r"^(clinical-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+|amq\.default)$",
        "read": r"^(clinical-aithena-.*|amq\.gen-.*|amq_[0-9a-f]+)$",
    },
    "ask-aithena-stomp": {
        "tags": [],
        "configure": r"^stomp-subscription-.*$",
        "write": r"^stomp-subscription-.*$",
        "read": r"^(ask-aithena-exchange|stomp-subscription-.*)$",
    },
}
GUEST = {"tags": ["administrator"], "configure": ".*", "write": ".*", "read": ".*"}
EXCHANGES = ["ask-aithena-exchange", "clinical-aithena-exchange"]


def generate_password() -> str:
    alphabet = string.ascii_letters + string.digits
    return "".join(secrets.choice(alphabet) for _ in range(32))


def rabbit_password_hash(password: str, salt: bytes | None = None) -> str:
    """RabbitMQ rabbit_password_hashing_sha256: base64(salt4 + sha256(salt4 + password))."""
    salt = os.urandom(4) if salt is None else salt
    return base64.b64encode(salt + hashlib.sha256(salt + password.encode()).digest()).decode()


def build_definitions(passwords: dict[str, str], include_guest: bool) -> dict:
    users = {name: (spec, passwords[name]) for name, spec in USERS.items()}
    if include_guest:
        users["guest"] = (GUEST, "guest")
    return {
        "users": [
            {"name": name, "password_hash": rabbit_password_hash(pw),
             "hashing_algorithm": HASHING_ALGORITHM, "tags": spec["tags"]}
            for name, (spec, pw) in users.items()
        ],
        "vhosts": [{"name": "/"}],
        "permissions": [
            {"user": name, "vhost": "/", "configure": spec["configure"],
             "write": spec["write"], "read": spec["read"]}
            for name, (spec, _) in users.items()
        ],
        "exchanges": [
            {"name": name, "vhost": "/", "type": "topic", "durable": True,
             "auto_delete": False, "internal": False, "arguments": {}}
            for name in EXCHANGES
        ],
    }


def amqps_url(user: str, password: str, host: str) -> str:
    return f"amqps://{user}:{password}@{host}:5671/?cafile={CA_FILE}"


def secret_manifest(namespace: str, name: str, data: dict[str, str]) -> dict:
    return {
        "apiVersion": "v1",
        "kind": "Secret",
        "metadata": {"name": name, "namespace": namespace, "labels": dict(MANAGED_BY)},
        "type": "Opaque",
        "data": {k: base64.b64encode(v.encode()).decode() for k, v in data.items()},
    }


def client_secrets(passwords: dict[str, str]) -> list[dict]:
    return [
        secret_manifest("box", "ask-aithena-agent-rabbitmq", {
            "RABBITMQ_URL": amqps_url("ask-aithena-agent", passwords["ask-aithena-agent"],
                                      "rabbitmq-service"),
        }),
        secret_manifest("box", "ask-aithena-app-rabbitmq", {
            "STOMP_LOGIN": "ask-aithena-stomp",
            "STOMP_PASSCODE": passwords["ask-aithena-stomp"],
        }),
        secret_manifest("clinical-aithena", "clinical-aithena-api-rabbitmq", {
            "RABBITMQ_URL": amqps_url("clinical-aithena", passwords["clinical-aithena"],
                                      "rabbitmq-service.box.svc.cluster.local"),
        }),
    ]


def ensure_passwords(existing: dict[str, str]) -> dict[str, str]:
    return {name: existing.get(name) or generate_password() for name in USERS}


# --- kubectl I/O ---------------------------------------------------------------

def _kubectl() -> list[str]:
    return shlex.split(os.environ.get("KUBECTL", "microk8s kubectl"))


def read_users_secret() -> dict[str, str]:
    r = subprocess.run(_kubectl() + ["-n", NAMESPACE, "get", "secret", USERS_SECRET,
                                     "-o", "json", "--ignore-not-found"],
                       capture_output=True, text=True, check=True)
    if not r.stdout.strip():
        return {}
    data = json.loads(r.stdout).get("data") or {}
    return {k: base64.b64decode(v).decode() for k, v in data.items()}


def apply(manifests: list[dict]) -> None:
    doc = json.dumps({"apiVersion": "v1", "kind": "List", "items": manifests})
    subprocess.run(_kubectl() + ["apply", "-f", "-"], input=doc, text=True, check=True)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--include-guest", action="store_true")
    args = ap.parse_args(argv)

    existing = read_users_secret()
    passwords = ensure_passwords(existing)
    created = sorted(set(passwords) - set(existing))
    defs = build_definitions(passwords, include_guest=args.include_guest)
    apply([
        secret_manifest(NAMESPACE, USERS_SECRET, passwords),
        secret_manifest(NAMESPACE, DEFINITIONS_SECRET, {"definitions.json": json.dumps(defs, indent=2)}),
        *client_secrets(passwords),
    ])
    print(f"users: {sorted(passwords)}; newly generated: {created or 'none'}; "
          f"guest {'INCLUDED' if args.include_guest else 'excluded'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
