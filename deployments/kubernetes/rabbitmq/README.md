# RabbitMQ (`box/rabbitmq`)

Message broker for real-time status updates:

| Client | Protocol | User | Credentials from |
|---|---|---|---|
| `box/ask-aithena-agent` | AMQPS `rabbitmq-service:5671` | `ask-aithena-agent` | Secret `box/ask-aithena-agent-rabbitmq` → `RABBITMQ_URL` |
| `box/ask-aithena-app` (Node server relays the browser's Web-STOMP) | WSS `rabbitmq-service:15673/ws` | `ask-aithena-stomp` | Secret `box/ask-aithena-app-rabbitmq` → `STOMP_LOGIN`, `STOMP_PASSCODE` |
| `clinical-aithena/clinical-aithena-api` | AMQPS `rabbitmq-service.box.svc.cluster.local:5671` | `clinical-aithena` | Secret `clinical-aithena/clinical-aithena-api-rabbitmq` → `RABBITMQ_URL` |
| administrators | management API/UI `15672` via `kubectl port-forward` | `admin` | Secret `box/rabbitmq-users` → key `admin` |

There is **no `guest` user** and **no plaintext AMQP**. The browser never holds a
RabbitMQ credential: `apps/ask-aithena-app/lib/stomp-auth-relay.js` injects the
STOMP login server-side. Its frame gate also limits what an anonymous browser can
do with that session:
- The first frame must be CONNECT; the relay rebuilds it.
- After that, only SUBSCRIBE to `/exchange/ask-aithena-exchange/session.<id>` (no
  wildcards) and UNSUBSCRIBE/ACK/NACK/DISCONNECT are passed.
- Anything else closes the socket.

Never let a second CONNECT reach the broker: it crashes the connection process,
and the crash report logs the first CONNECT's passcode.

## Files

| File | What |
|---|---|
| `tls.yaml` | cert-manager internal CA (`aithena-internal-ca`, 10 y) and server cert `box/rabbitmq-tls` (2 y, SANs `rabbitmq-service[.box[.svc[.cluster.local]]]`) |
| `sync-ca.sh` | copies the CA certificate (public part only) into ConfigMap `aithena-internal-ca` in the given namespaces; clients mount it at `/etc/aithena-ca/ca.crt` |
| `rabbitmq_secrets.py` (+ `test_rabbitmq_secrets.py`) | generates/keeps per-app passwords and writes all credential Secrets (see below) |
| `configmap.yaml` | `rabbitmq-plugins` (management, web_stomp) |
| `configmap-config.yaml` | `rabbitmq-config` → `/etc/rabbitmq/conf.d/20-aithena.conf` (definitions, TLS-only listeners) |
| `deployment.yaml` | the broker (single replica, **no persistent volume**: users/exchanges come from definitions at every boot) |
| `service_internal.yaml` | ClusterIP `rabbitmq-service`: 5671, 15673, 15672 |
| `networkpolicy.yaml` | only `box` + `clinical-aithena` may reach 5671/15673; 15672 from `box` only |

## Users and permissions (vhost `/`)

| user | configure | write | read |
|---|---|---|---|
| `admin` (administrator) | `.*` | `.*` | `.*` |
| `ask-aithena-agent` | `ask-aithena-*`, temp queues | same + `amq.default` | `ask-aithena-*`, temp queues |
| `clinical-aithena` | `clinical-aithena-*`, temp queues | same + `amq.default` | `clinical-aithena-*`, temp queues |
| `ask-aithena-stomp` | `stomp-subscription-*` | `stomp-subscription-*` | `ask-aithena-exchange`, `stomp-subscription-*` |

"Temp queues" = `amq.gen-*` (server-named) and `amq_<hex>` (aio-pika ≥ 9.5 names
anonymous queues client-side). `ask-aithena-stomp` can subscribe but cannot publish.
Exact regexes: `USERS` in `rabbitmq_secrets.py`.

## Deploy from scratch

```bash
K="microk8s kubectl"
$K apply -f tls.yaml && $K -n box wait certificate/rabbitmq-tls --for=condition=Ready --timeout=120s
./sync-ca.sh box clinical-aithena
python3 rabbitmq_secrets.py            # creates/keeps passwords, writes all Secrets
$K apply -f configmap.yaml -f configmap-config.yaml -f service_internal.yaml -f networkpolicy.yaml -f deployment.yaml
$K -n box rollout status deploy/rabbitmq
```

Clients reference the Secrets above and mount ConfigMap `aithena-internal-ca`;
their manifests are in `../ask-aithena-agent`, `../ask-aithena-app` and
`agents/clinical-aithena-agent/deployment/api`.

## `rabbitmq_secrets.py`

Source of truth: Secret `box/rabbitmq-users` (one key per user → plaintext password).
Re-running **never rotates** an existing password; it regenerates the derived
Secrets: `rabbitmq-definitions` (salted SHA-256 hashes only),
`ask-aithena-agent-rabbitmq`, `ask-aithena-app-rabbitmq`,
`clinical-aithena/clinical-aithena-api-rabbitmq`. Nothing is written to disk or argv.

```bash
python3 -m unittest test_rabbitmq_secrets   # tests
python3 rabbitmq_secrets.py                 # apply
```

### Rotate one password

```bash
K="microk8s kubectl"; U=clinical-aithena           # user to rotate
$K -n box patch secret rabbitmq-users --type json -p "[{\"op\":\"remove\",\"path\":\"/data/$U\"}]"
python3 rabbitmq_secrets.py                          # generates a new one for $U only
# set it on the running broker (definitions are only read at boot):
$K -n box get secret rabbitmq-users -o jsonpath="{.data.$U}" | base64 -d | { cat; echo; } \
  | $K -n box exec -i deploy/rabbitmq -- sh -c "read -r P; rabbitmqctl change_password $U \"\$P\""
$K -n <client-ns> rollout restart deploy/<client>  # pick up the new Secret
```

## Certificates

cert-manager renews `rabbitmq-tls` 30 days before its 2-year expiry. RabbitMQ only
reads certificate files at start, so **after a renewal run**
`microk8s kubectl -n box rollout restart deploy/rabbitmq`. The CA is valid for 10
years; if it is ever re-issued, re-run `sync-ca.sh` and restart all clients.

## Checks

```bash
C="microk8s kubectl -n box exec deploy/rabbitmq --"
$C rabbitmq-diagnostics -q listeners                 # 5671 amqp/ssl, 15673 https/web-stomp; no 5672
$C rabbitmqctl -q list_users                         # no guest
$C rabbitmqctl -q list_connections user ssl          # every row ssl=true
```

Note: a refused STOMP publish closes the connection with `1000 STOMP died`; the
reason (`ACCESS_REFUSED`) is only in the broker log, not delivered as an ERROR frame.
