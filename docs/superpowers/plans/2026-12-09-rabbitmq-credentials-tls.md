# RabbitMQ Credentials + TLS Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the default credentials on both cluster RabbitMQ instances (`box/rabbitmq` = `guest/guest`, `plane-ce/plane-app-rabbitmq-wl` = `plane/plane`) with strong per-application passwords, put every `box/rabbitmq` client connection on TLS, keep the STOMP credential out of the browser, and close the externally exposed NodePorts.

**Architecture:** `box/rabbitmq` stays a single non-persistent Deployment. Its users are loaded at boot from a `definitions.json` (salted SHA-256 hashes only) mounted from a Secret, and its TLS listeners (AMQPS 5671, Web-STOMP 15673) use a server cert issued by a new cert-manager internal CA. Every client reads its credentials from a Secret and verifies the server against the CA. The Ask Aithena browser now sends no credentials; the app's Node server relays the WebSocket and injects the STOMP login/passcode itself. Rollout is additive (new users and TLS alongside `guest` and plaintext), then clients move one at a time, then a lockdown task removes `guest` and plaintext.

**Tech Stack:** RabbitMQ 4.1.2 (+ `rabbitmq_web_stomp`), cert-manager (already running), Python stdlib (secrets script), Node 20 `ws@8` + `node:test` (relay), aio-pika/aiormq (`amqps://…?cafile=` is supported: aiormq 6.8.1 in agent, 6.9.2 in clinical API), Plane Helm chart `makeplane/plane-ce` 1.4.0.

**Spec:** Agreed in the conversation of 2026-12-09 (summarized under *Decisions* below; executors treat that section as the spec).

## Decisions (the spec)

1. "Secure hash using SSL" = strong per-app passwords (stored by RabbitMQ as salted hashes) **plus** TLS on every `box/rabbitmq` connection. Not x509 client-cert auth.
2. Ask Aithena browser credentials: **Option A**: the app's `server.js` injects the STOMP credentials server-side, and the browser never holds them.
3. NodePorts `box/rabbitmq-service-external` (32174) and `box/rabbitmq-service-management` (32104) are unused and get **deleted**.
4. Plane is **in scope** for password rotation. Plane TLS is **not** in this plan (see *Open decision*).

## Global Constraints

- Kubectl is `microk8s kubectl`; helm is `microk8s helm3`.
- Passwords: 32 chars, `[A-Za-z0-9]` only (no URL-encoding needed). Generated with `secrets.choice`. Plaintext lives **only** in K8s Secrets, never in git, never on a command line that is logged.
- RabbitMQ users on `box/rabbitmq`, vhost `/`:

  | user | tags | configure | write | read |
  |---|---|---|---|---|
  | `admin` | `administrator` | `.*` | `.*` | `.*` |
  | `ask-aithena-agent` | — | `^(ask-aithena-.*\|amq\.gen-.*)$` | `^(ask-aithena-.*\|amq\.gen-.*\|amq\.default)$` | `^(ask-aithena-.*\|amq\.gen-.*)$` |
  | `clinical-aithena` | — | `^(clinical-aithena-.*\|amq\.gen-.*)$` | `^(clinical-aithena-.*\|amq\.gen-.*\|amq\.default)$` | `^(clinical-aithena-.*\|amq\.gen-.*)$` |
  | `ask-aithena-stomp` | — | `^stomp-subscription-.*$` | `^stomp-subscription-.*$` | `^(ask-aithena-exchange\|stomp-subscription-.*)$` |
  | `guest` (Tasks 3–7 only) | `administrator` | `.*` | `.*` | `.*` |

- `definitions.json` also declares exchanges `ask-aithena-exchange` and `clinical-aithena-exchange`: `type: topic, durable: true, auto_delete: false, internal: false, arguments: {}` (matches the live attributes; a mismatch makes client declares fail with PRECONDITION_FAILED).
- Names (exact):
  - Secrets in `box`: `rabbitmq-users` (keys = usernames → plaintext), `rabbitmq-definitions` (`definitions.json`), `ask-aithena-agent-rabbitmq` (`RABBITMQ_URL`), `ask-aithena-app-rabbitmq` (`STOMP_LOGIN`, `STOMP_PASSCODE`), `rabbitmq-tls` (cert-manager output).
  - Secret in `clinical-aithena`: `clinical-aithena-api-rabbitmq` (`RABBITMQ_URL`).
  - ConfigMaps: `box/rabbitmq-config` (`20-aithena.conf`), `aithena-internal-ca` (`ca.crt`) in both `box` and `clinical-aithena`.
  - cert-manager: ClusterIssuer `selfsigned-bootstrap`; Certificate `cert-manager/aithena-internal-ca` (secret `aithena-internal-ca`, isCA, 87600h); ClusterIssuer `aithena-internal-ca`; Certificate `box/rabbitmq-tls` (87600h/5 = 17520h, renewBefore 720h).
  - Server cert DNS SANs: `rabbitmq-service`, `rabbitmq-service.box`, `rabbitmq-service.box.svc`, `rabbitmq-service.box.svc.cluster.local`.
- Client endpoints (CA mounted at `/etc/aithena-ca/ca.crt` from ConfigMap `aithena-internal-ca`, never from `rabbitmq-tls`, which holds the server key):
  - agent: `amqps://ask-aithena-agent:<pw>@rabbitmq-service:5671/?cafile=/etc/aithena-ca/ca.crt`
  - clinical API: `amqps://clinical-aithena:<pw>@rabbitmq-service.box.svc.cluster.local:5671/?cafile=/etc/aithena-ca/ca.crt`
  - app relay upstream: `wss://rabbitmq-service:15673/ws`, CA via env `RABBITMQ_CA_FILE=/etc/aithena-ca/ca.crt`
- Repo work happens in a worktree of `polusai/aithena` (`/polus1/schaubnj/clinical-aithena`) on branch `feat/rabbitmq-auth-tls` cut from `origin/main`. Commit locally; **do not push** without the user's go-ahead. The main checkout has unrelated dirty files; don't touch them.
- Backups go to `/home/schaubnj/rabbitmq-migration-2026-12-09/` (`chmod 700`). Any file in it holding a secret is `chmod 600`.

## Review Focus

1. **Wrong permission regex locks a client out after the switch.** Expected: each client works end-to-end as its new user *before* `guest` is removed. Pinned by the per-user live checks in Task 3 Step 6 and the end-to-end checks in Tasks 4, 5, 7.
2. **Browser tries to log in as someone else** (sends its own `login`/`passcode`, duplicate headers, or `STOMP` instead of `CONNECT`). Expected: upstream only ever sees the server's credentials. Pinned by the relay tests in Task 6 Step 1.
3. **Relay misses an upstream failure** (RabbitMQ restarting). Expected: the browser socket closes promptly so stompjs's 5 s reconnect kicks in. No hung socket. Pinned by `upstream unreachable closes client with 1011` in Task 6.
4. **The clinical API pulls new `:latest` code on restart.** Expected: only the env changes. Pinned by the digest pin in Task 5 Step 1.
5. **Plaintext remains reachable after lockdown** (Service port, or a direct pod IP). Expected: 5672/15674 unreachable from other pods, and 5671/15673 reachable from `box` + `clinical-aithena` only. Pinned by the NetworkPolicy probes in Task 8 Step 5.

## Open decision (not in this plan)

**Plane TLS.** The `plane-ce` 1.4.0 chart can't mount a TLS config into its RabbitMQ StatefulSet or a CA into the Plane pods. Kombu's `amqps://` uses the system trust store, so Plane pods would need a merged CA bundle. Both would have to be patched outside the chart (Helm post-renderer), and a plain `helm upgrade` would revert them. Plane's broker is a headless ClusterIP with no external exposure. Options: (a) Helm post-renderer with kustomize patches, (b) point Plane at `box/rabbitmq` via `rabbitmq.external_rabbitmq_url` on a `plane` vhost plus a CA-bundle patch, (c) accept password-only for Plane. Decide before a follow-up plan.

## Side findings (separate tickets)

- `box/ask-aithena-queue` holds 146 messages with **0 consumers** (non-durable, bound `session.*`). It grows until the RabbitMQ pod restarts.
- Ingress `box/aithena-ingress-askaithena` has no `tls:` block (port 80 only).
- `polusai/aithena` has no source for the deployed `ask-aithena-app:1.2.1`. The deployed `server.js` differs from `main` (adds `next.config.js` basePath loading and the `/askaithena/api/rabbitmq/ws` path). Ask the maintainer to push the 1.2.1 source.
- `deployments/helm/ask-aithena/*` still defaults to `guest`. Task 9 removes the defaults.

---

### Task 1: Backups and close the NodePorts

**Files:** none in repo.

- [ ] **Step 1: Back up every object this plan touches**

```bash
B=/home/schaubnj/rabbitmq-migration-2026-12-09; mkdir -p $B && chmod 700 $B; K="microk8s kubectl"
$K -n box get deploy rabbitmq ask-aithena-agent ask-aithena-app -o yaml > $B/box-deploys.yaml
$K -n box get svc rabbitmq-service rabbitmq-service-external rabbitmq-service-management -o yaml > $B/box-rabbit-svcs.yaml
$K -n box get cm rabbitmq-plugins ask-aithena-app-config -o yaml > $B/box-cms.yaml
$K -n clinical-aithena get deploy clinical-aithena-api cm/clinical-aithena-api-config -o yaml > $B/clinical.yaml
(umask 077; microk8s helm3 get values plane-app -n plane-ce -a -o yaml > $B/plane-values.yaml)
```
Expected: five non-empty files; `plane-values.yaml` is mode 600.

- [ ] **Step 2: Delete the two NodePort Services**

`$K -n box delete svc rabbitmq-service-external rabbitmq-service-management`

- [ ] **Step 3: Verify closed**

Run: `for p in 32104 32174; do timeout 3 bash -c "echo > /dev/tcp/10.134.110.20/$p" && echo "$p OPEN" || echo "$p closed"; done`
Expected: `32104 closed`, `32174 closed`. The Ask Aithena UI still streams status (it uses `rabbitmq-service`, not the NodePorts).

---

### Task 2: Internal CA and the RabbitMQ server certificate

**Files:**
- Create: `deployments/kubernetes/rabbitmq/tls.yaml` (both ClusterIssuers + both Certificates)
- Create: `deployments/kubernetes/rabbitmq/sync-ca.sh`: copies `ca.crt` from secret `cert-manager/aithena-internal-ca` into ConfigMap `aithena-internal-ca` in each namespace given as an argument (`create --dry-run=client -o yaml | apply`, so it's idempotent).

**Interfaces:** Produces Secret `box/rabbitmq-tls` (`tls.crt`, `tls.key`, `ca.crt`) and ConfigMaps `aithena-internal-ca` in `box` and `clinical-aithena`.

- [ ] **Step 1: Write `tls.yaml`** with the exact names, durations and SANs from Global Constraints. The CA Certificate lives in namespace `cert-manager`, so the CA ClusterIssuer can read its secret.
- [ ] **Step 2: Apply and wait**

Run: `$K apply -f deployments/kubernetes/rabbitmq/tls.yaml && $K -n box wait certificate/rabbitmq-tls --for=condition=Ready --timeout=120s`
Expected: `certificate.cert-manager.io/rabbitmq-tls condition met`

- [ ] **Step 3: Verify the chain and SANs**

Run: `$K -n box get secret rabbitmq-tls -o jsonpath='{.data.tls\.crt}' | base64 -d | openssl x509 -noout -issuer -ext subjectAltName -enddate`
Expected: issuer CN is the internal CA; all four SANs present; enddate is about 2 years out.

- [ ] **Step 4: Distribute the CA**: `./deployments/kubernetes/rabbitmq/sync-ca.sh box clinical-aithena`. Then `$K -n clinical-aithena get cm aithena-internal-ca -o jsonpath='{.data.ca\.crt}' | openssl x509 -noout -subject` prints the CA subject.
- [ ] **Step 5: Commit** `tls.yaml` and `sync-ca.sh` (`feat(rabbitmq): internal CA and server certificate`).

---

### Task 3: Users, definitions, TLS listeners on `box/rabbitmq` (additive; `guest` still works)

**Files:**
- Create: `deployments/kubernetes/rabbitmq/rabbitmq_secrets.py`
- Create: `deployments/kubernetes/rabbitmq/test_rabbitmq_secrets.py`
- Create: `deployments/kubernetes/rabbitmq/configmap-config.yaml` (`box/rabbitmq-config`)
- Modify: `deployments/kubernetes/rabbitmq/deployment.yaml` (replace with the live spec plus the changes below)
- Modify: `deployments/kubernetes/rabbitmq/service_internal.yaml` (add ports 5671 `amqps`, 15673 `stomp-wss`)
- Delete: `deployments/kubernetes/rabbitmq/service_external.yaml`, `service_management.yaml`

**Interfaces (`rabbitmq_secrets.py`, stdlib only):**
- `USERS: dict[str, dict]`: the permission/tag table from Global Constraints
- `generate_password() -> str`
- `rabbit_password_hash(password: str, salt: bytes | None = None) -> str`: `base64(salt4 + sha256(salt4 + utf8(password)))`, i.e. RabbitMQ's `rabbit_password_hashing_sha256` format
- `build_definitions(passwords: dict[str, str], include_guest: bool) -> dict`: users, vhost `/`, permissions, the two exchanges
- `amqps_url(user: str, password: str, host: str) -> str`: port 5671, path `/`, query `cafile=/etc/aithena-ca/ca.crt`
- CLI `python3 rabbitmq_secrets.py [--include-guest]`: reads `box/rabbitmq-users` if it exists, otherwise generates every password and creates it. Then (re)applies `rabbitmq-definitions`, `ask-aithena-agent-rabbitmq`, `ask-aithena-app-rabbitmq` and `clinical-aithena/clinical-aithena-api-rabbitmq` via `kubectl apply -f -` on stdin (secrets never touch argv or disk). Re-running never rotates existing passwords.

- [ ] **Step 1: Write the failing tests** (`python3 -m unittest`):
  - `test_hash_roundtrip`: decoded hash is 36 bytes and `sha256(d[:4] + b"pw").digest() == d[4:]`
  - `test_hash_fixed_salt`: `rabbit_password_hash("pw", b"\x00\x01\x02\x03")` equals the value computed inline from the formula
  - `test_definitions_without_guest`: user names are exactly `{admin, ask-aithena-agent, clinical-aithena, ask-aithena-stomp}`; every user has `"hashing_algorithm": "rabbit_password_hashing_sha256"`; no plaintext password string appears in `json.dumps(defs)`
  - `test_definitions_with_guest`: also contains `guest` with tag `administrator`
  - `test_permissions_match_table`: `ask-aithena-stomp` read regex matches `ask-aithena-exchange` and `stomp-subscription-abc` but not `clinical-aithena-exchange`; its write regex does not match `ask-aithena-exchange`
  - `test_exchanges`: both exchanges are `topic`, `durable: True`, `auto_delete: False`
  - `test_amqps_url`: `amqps_url("u","p","h") == "amqps://u:p@h:5671/?cafile=/etc/aithena-ca/ca.crt"`
  - `test_generate_password`: 32 chars, all alphanumeric, two calls differ
- [ ] **Step 2: Run, expect FAIL** (`ModuleNotFoundError`): `cd deployments/kubernetes/rabbitmq && python3 -m unittest test_rabbitmq_secrets -v`
- [ ] **Step 3: Implement `rabbitmq_secrets.py`** to the interfaces above.
- [ ] **Step 4: Run, expect all PASS.**
- [ ] **Step 5: Write `configmap-config.yaml`**, mounted as `/etc/rabbitmq/conf.d/20-aithena.conf`:

```ini
load_definitions = /etc/rabbitmq/definitions/definitions.json
listeners.tcp.default = 5672
listeners.ssl.default = 5671
ssl_options.cacertfile = /etc/rabbitmq/tls/ca.crt
ssl_options.certfile   = /etc/rabbitmq/tls/tls.crt
ssl_options.keyfile    = /etc/rabbitmq/tls/tls.key
ssl_options.verify     = verify_none
ssl_options.fail_if_no_peer_cert = false
ssl_options.versions.1 = tlsv1.3
ssl_options.versions.2 = tlsv1.2
web_stomp.tcp.port = 15674
web_stomp.ssl.port = 15673
web_stomp.ssl.cacertfile = /etc/rabbitmq/tls/ca.crt
web_stomp.ssl.certfile   = /etc/rabbitmq/tls/tls.crt
web_stomp.ssl.keyfile    = /etc/rabbitmq/tls/tls.key
loopback_users = none
```

Deployment changes: drop env `RABBITMQ_DEFAULT_USER`/`RABBITMQ_DEFAULT_PASS`; mount `rabbitmq-config` (subPath `20-aithena.conf`), Secret `rabbitmq-definitions` at `/etc/rabbitmq/definitions` and Secret `rabbitmq-tls` at `/etc/rabbitmq/tls` (both `readOnly`, `defaultMode: 0440`, plus pod `fsGroup: 999`); add container ports 5671 and 15673; add a `tcpSocket` readiness probe on 5671.

- [ ] **Step 6: Apply.** This restarts RabbitMQ. Expect a ~30 s blip in Ask Aithena/Clinical status streams, and the stale non-durable `ask-aithena-queue` is dropped.

```bash
python3 deployments/kubernetes/rabbitmq/rabbitmq_secrets.py --include-guest
$K apply -f deployments/kubernetes/rabbitmq/configmap-config.yaml -f deployments/kubernetes/rabbitmq/service_internal.yaml -f deployments/kubernetes/rabbitmq/deployment.yaml
$K -n box rollout status deploy/rabbitmq --timeout=180s
```

- [ ] **Step 7: Verify.** Every check must pass before Task 4.
  - `$K -n box exec deploy/rabbitmq -- rabbitmq-diagnostics -q listeners` lists `amqp/ssl` 5671, `stomp/web-stomp/ssl` 15673, plus 5672 and 15674.
  - `rabbitmqctl list_users` shows the 4 new users plus `guest`. For each user, `rabbitmqctl authenticate_user <user>` with the password read from `rabbitmq-users` (stdin, not argv) prints `Success`.
  - TLS: `$K -n box exec deploy/rabbitmq -- sh -c 'openssl s_client -connect rabbitmq-service:5671 -servername rabbitmq-service -CAfile /etc/rabbitmq/tls/ca.crt </dev/null 2>/dev/null | grep "Verify return code"'` gives `0 (ok)`. Same for 15673.
  - Permission smoke test from the agent pod (it has aio-pika). With the agent's URL (CA path swapped to a temp copy), connect, declare `ask-aithena-exchange` passively, and publish to it with routing key `session.test`. Expected: no exception. As `ask-aithena-stomp`, publishing to `ask-aithena-exchange` raises `ACCESS_REFUSED`.
  - Existing clients reconnected as `guest`: `rabbitmqctl list_connections user peer_host` shows 2 `guest` rows.
- [ ] **Step 8: Commit** (`feat(rabbitmq): per-app users via definitions, TLS listeners`).

---

### Task 4: Ask Aithena agent → own user over AMQPS

**Files:** Modify `deployments/kubernetes/ask-aithena-agent/deployment.yaml` (sync to live spec first, then change).

- [ ] **Step 1: Change `RABBITMQ_URL`** from a literal to `valueFrom.secretKeyRef {name: ask-aithena-agent-rabbitmq, key: RABBITMQ_URL}`. Mount ConfigMap `aithena-internal-ca` at `/etc/aithena-ca` (readOnly).
- [ ] **Step 2: Apply**, then `$K -n box rollout status deploy/ask-aithena-agent --timeout=300s`
- [ ] **Step 3: Verify**
  - `rabbitmqctl list_connections user ssl peer_host` shows `ask-aithena-agent  true` and no `guest` row from the agent pod IP.
  - Agent logs since rollout contain no `ACCESS_REFUSED`, `PRECONDITION_FAILED` or `SSL` errors.
  - End-to-end: ask a question at `https://polus1.ncats.nih.gov/askaithena/`. Status updates still stream (the app is still on `guest`, so this proves the agent's publish permissions).
- [ ] **Step 4: Commit** (`feat(ask-aithena-agent): RabbitMQ creds from Secret, AMQPS`).

---

### Task 5: Clinical Aithena API → own user over AMQPS

**Files:** none in `polusai/aithena` (no manifest for it exists there). Record the live diff in `deployments/kubernetes/rabbitmq/README.md` under "Clients".

- [ ] **Step 1: Pin the image** to the running digest so the restart can't pull new `:latest` code: `$K -n clinical-aithena set image deploy/clinical-aithena-api <container>=docker.io/polusai/ctaithena-api@sha256:d18a4c0d2432bef6cce1099f76de2c152f0ee78a60ef53654696519ef0a18c15`. Re-read the digest from `.status.containerStatuses[0].imageID` first; use it if it differs.
- [ ] **Step 2: Remove `RABBITMQ_URL`** from ConfigMap `clinical-aithena-api-config`. Add an explicit env `RABBITMQ_URL` from Secret `clinical-aithena-api-rabbitmq` and the CA mount `/etc/aithena-ca`, in one `kubectl patch` so it rolls out once.
- [ ] **Step 3: Verify**
  - `list_connections` shows `clinical-aithena  true` and no `guest` row from the clinical pod.
  - API logs since rollout show `Published status` / `Subscribed to session.` lines, with no AMQP or SSL errors.
  - End-to-end: run one trial match in the Clinical Aithena UI. Status updates appear.

---

### Task 6: STOMP auth relay (source, TDD)

**Files:**
- Create: `apps/ask-aithena-app/lib/stomp-auth-relay.js` (CommonJS)
- Create: `apps/ask-aithena-app/lib/stomp-auth-relay.test.js`
- Modify: `apps/ask-aithena-app/package.json` (script `"test:server": "node --test lib/"`)
- Modify: `apps/ask-aithena-app/src/services/rabbitmq.ts:118-121` (`connectHeaders: {}`, with a comment that the server injects credentials)

**Interfaces:**
- `rewriteConnectFrame(data: string, creds: {login: string, passcode: string}) -> string`: if the frame command (first line) is `CONNECT` or `STOMP`, drop every `login:`/`passcode:` header line and insert exactly one of each with `creds`, preserving the other headers, the blank line and the trailing `\0`. Any other frame is returned unchanged.
- `createStompAuthRelay({upstreamUrl: string, login: string, passcode: string, ca?: Buffer}) -> {handleUpgrade(req, socket, head): void, close(): void}`: a `ws` `WebSocketServer({noServer: true})`. It accepts the client, choosing the first of the client's offered subprotocols in `['v12.stomp','v11.stomp','v10.stomp']`, and opens `new WebSocket(upstreamUrl, [chosen], {ca})`. Client messages are queued until the upstream is open. Every client frame passes through `rewriteConnectFrame` (binary frames are decoded as UTF-8 for the check and forwarded in their original type). Upstream messages go to the client unchanged. When either side closes, the other is closed; an upstream error closes the client with code 1011.

- [ ] **Step 1: Write failing tests** (`node:test` + `assert`; integration tests use real `ws` servers on port 0):
  - `rewrites CONNECT credentials`: input `"CONNECT\naccept-version:1.2\nlogin:guest\npasscode:guest\nhost:/\n\n\0"` → contains `login:svc\n` and `passcode:s3cr3t\n`, does not contain `guest`, contains `accept-version:1.2` and `host:/`, ends with `"\n\n\0"`
  - `inserts credentials when absent`: `"CONNECT\naccept-version:1.2\n\n\0"` → contains both headers
  - `rewrites STOMP command too`
  - `collapses duplicate login headers`: `"CONNECT\nlogin:a\nlogin:b\npasscode:x\n\n\0"` → exactly one `login:` line, and it's `login:svc`
  - `leaves other frames untouched`: SUBSCRIBE frame and heartbeat `"\n"` come back identical
  - `relay injects creds upstream`: a client offering `v12.stomp` sends CONNECT with guest → the fake upstream's first message contains `login:svc` and not `guest`; the upstream replies `"CONNECTED\nversion:1.2\n\n\0"` → the client receives it verbatim; the negotiated protocol on both legs is `v12.stomp`
  - `queues frames sent before upstream opens`: the upstream delays its handshake 200 ms; the CONNECT still arrives, rewritten
  - `upstream unreachable closes client with 1011`: upstream URL `ws://127.0.0.1:1/ws` → the client's `close` event fires with code 1011 within 2000 ms
  - `client close closes upstream`
- [ ] **Step 2: Run, expect FAIL**: `cd apps/ask-aithena-app && node --test lib/`
- [ ] **Step 3: Implement** to the interfaces.
- [ ] **Step 4: Run, expect all PASS.**
- [ ] **Step 5: Commit** (`feat(ask-aithena-app): server-side STOMP credential injection relay`).

---

### Task 7: Wire the relay into the 1.2.1 server, build the overlay image, deploy

The `polusai/aithena` source is 1.2.0 and the running image is 1.2.1 (see Side findings). So the fix ships as an **overlay on `camilovelezr/ask-aithena-app:1.2.1`**: the deployed `server.js` plus the relay, and the compiled client chunk patched to drop the hardcoded creds. The image already contains `ws` and `http-proxy`, so no `npm install` is needed.

**Files:**
- Modify: `apps/ask-aithena-app/server.js`. First commit the **deployed 1.2.1 `server.js` verbatim** (`chore: sync server.js with deployed 1.2.1`), then change it:
  - at startup in production, throw if `STOMP_LOGIN` or `STOMP_PASSCODE` is unset;
  - build `createStompAuthRelay({upstreamUrl: runtimeConfig.internalRabbitmqWsUrl, login, passcode, ca: RABBITMQ_CA_FILE ? fs.readFileSync(...) : undefined})`;
  - in the `upgrade` handler, keep the existing path matching (`/rabbitmq/ws`, `/askaithena/rabbitmq/ws`, `/askaithena/api/rabbitmq/ws`, `*/rabbitmq/ws`) but call `relay.handleUpgrade(req, socket, head)` instead of `wsProxy.ws(...)`;
  - stop logging `req.headers` on upgrade (cookie leakage).
- Create: `apps/ask-aithena-app/Dockerfile.overlay-1.2.1`: `FROM camilovelezr/ask-aithena-app:1.2.1`. Copy `server.js` and `lib/stomp-auth-relay.js` into `/app`. In the build, `sed` `connectHeaders:{login:"guest",passcode:"guest"}` → `connectHeaders:{}` across `/app/.next/static/chunks/**/*.js`, and **fail the build** if `grep -rq 'passcode:"guest"' /app/.next` still matches. Run as `nextjs`.
- Modify: `deployments/kubernetes/ask-aithena-app/deployment.yaml` and `configmap.yaml` (sync to live first): image `localhost:32000/ask-aithena-app:1.2.1-stompauth.1`, `envFrom` Secret `ask-aithena-app-rabbitmq`, env `RABBITMQ_CA_FILE=/etc/aithena-ca/ca.crt`, CA mount, and ConfigMap `INTERNAL_RABBITMQ_WS_URL=wss://rabbitmq-service:15673/ws`.

- [ ] **Step 1: Run relay tests again** (`node --test lib/`). PASS.
- [ ] **Step 2: Build and push**

```bash
docker build -f apps/ask-aithena-app/Dockerfile.overlay-1.2.1 -t localhost:32000/ask-aithena-app:1.2.1-stompauth.1 apps/ask-aithena-app
docker push localhost:32000/ask-aithena-app:1.2.1-stompauth.1
```
Expected: the build succeeds (the guest-cred guard passes) and the push succeeds.

- [ ] **Step 3: Apply** ConfigMap and Deployment; `rollout status` the deployment (2 replicas).
- [ ] **Step 4: Verify**
  - Scripted probe from outside the cluster: a Node `ws` client connects to `wss://polus1.ncats.nih.gov/askaithena/api/rabbitmq/ws` with subprotocol `v12.stomp`, sends `CONNECT` **with no credentials**, and gets back a frame starting `CONNECTED`.
  - Same probe sending `SEND\ndestination:/exchange/ask-aithena-exchange/session.x\n\nhi\0` gets an `ERROR` frame (access refused): the browser identity can't publish.
  - `list_connections user ssl protocol` shows `ask-aithena-stomp  true  {'Web STOMP',...}` and no `guest`.
  - Browser end-to-end: ask a question, status updates stream; DevTools → the `page-*.js` source no longer contains `passcode`.
- [ ] **Step 5: Commit** (`feat(ask-aithena-app): 1.2.1 overlay with server-side STOMP auth over WSS`).

---

### Task 8: Lockdown: remove `guest`, kill plaintext, restrict network

**Files:**
- Modify: `deployments/kubernetes/rabbitmq/configmap-config.yaml`: `listeners.tcp = none` (replaces `listeners.tcp.default = 5672`); drop `loopback_users = none`.
- Modify: `deployments/kubernetes/rabbitmq/service_internal.yaml`: ports 5671, 15673, 15672 only.
- Create: `deployments/kubernetes/rabbitmq/networkpolicy.yaml`: pods `app=rabbitmq` accept 5671 and 15673 from namespaces `box` and `clinical-aithena` (`kubernetes.io/metadata.name` selector), 15672 from `box` only, and nothing else.

- [ ] **Step 1: Preconditions.** `list_connections user` shows **no** `guest` rows; otherwise stop and find the straggler.
- [ ] **Step 2: Re-run** `python3 deployments/kubernetes/rabbitmq/rabbitmq_secrets.py` (no `--include-guest`). It re-uses the passwords and drops `guest`.
- [ ] **Step 3: Apply** config, service and networkpolicy, then `rollout restart deploy/rabbitmq` and wait. Clients reconnect on their own: aio-pika robust connections and stompjs 5 s reconnect.
- [ ] **Step 4: Verify the broker**
  - `rabbitmq-diagnostics -q listeners`: no 5672.
  - `rabbitmqctl list_users`: no `guest`.
  - `rabbitmqctl list_connections user ssl`: all three clients back, every row `ssl=true`.
- [ ] **Step 5: Verify the network.** Get the RabbitMQ pod IP (`$P`).
  - From the `sparta` namespace (`$K -n sparta exec deploy/sparta-backend -- python3 -c "import socket;socket.create_connection(('$P',5671),3)"`): times out.
  - From `clinical-aithena-api`: connects.
  - From `ask-aithena-agent`: connecting to `$P:15674` times out (plaintext Web-STOMP is bound but unreachable).
- [ ] **Step 6: End-to-end once more** for Ask Aithena (status streams) and Clinical Aithena (status updates).
- [ ] **Step 7: Commit** (`feat(rabbitmq): drop guest and plaintext, add NetworkPolicy`).

---

### Task 9: Plane: rotate `plane/plane`

**Files:** none in repo (Helm-managed). Values file at `/home/schaubnj/rabbitmq-migration-2026-12-09/plane-rabbit.yaml`, mode 600, deleted at the end.

- [ ] **Step 1: Confirm the chart keys**: `microk8s helm3 show values makeplane/plane-ce --version 1.4.0 | grep -nE "default_user|default_password"` shows `rabbitmq.default_password`.
- [ ] **Step 2: Dry-run diff.** Write the values file (`rabbitmq: {default_password: <new 32-char pw>}`). Then diff `helm template plane-app makeplane/plane-ce --version 1.4.0 -n plane-ce -f $B/plane-values.yaml -f plane-rabbit.yaml` against `helm get manifest plane-app -n plane-ce`. Expected: the only changes are `AMQP_URL` (in `plane-app-app-secrets`) and `RABBITMQ_DEFAULT_PASS`. Any other diff: stop.
- [ ] **Step 3: Change the live password first** (the broker's data is persistent, so the env var alone does nothing): pipe the password on stdin to `$K -n plane-ce exec -i plane-app-rabbitmq-wl-0 -- rabbitmqctl change_password plane`. Existing connections stay up.
- [ ] **Step 4: Upgrade**: `microk8s helm3 upgrade plane-app makeplane/plane-ce --version 1.4.0 -n plane-ce --reuse-values -f plane-rabbit.yaml`. Then `rollout restart` `plane-app-api-wl`, `plane-app-worker-wl` and `plane-app-beat-worker-wl` and wait.
- [ ] **Step 5: Verify**
  - `rabbitmqctl authenticate_user plane` with the new password: `Success`. With `plane`: fails.
  - `list_connections user` shows `plane` connections re-established after the restart time.
  - Worker logs show `Connected to amqp://plane:**@plane-app-rabbitmq` with no auth errors.
  - Create a Plane work item with an assignee; the notification task runs (worker log shows the task `succeeded`).
- [ ] **Step 6: `shred -u` the values file**; `plane-values.yaml` stays in the backup dir (mode 600).

---

### Task 10: Remove `guest` defaults from the repo and document

**Files:**
- Modify: `deployments/helm/ask-aithena/ask-aithena-agent-chart/values.yaml:84` (`url: ""`) and its template (use `required "rabbitmq.url is required"`).
- Modify: `deployments/kubernetes/ask-aithena-agent/secret_sample.yaml` (add `RABBITMQ_URL` placeholder).
- Modify: `deployments/kubernetes/rabbitmq/README.md`: architecture, users table, how to run `rabbitmq_secrets.py`, how to rotate one password (delete its key from `rabbitmq-users`, re-run, restart that client and `rabbitmq`), and cert renewal. The server cert renews 30 days before its 2-year expiry, and RabbitMQ picks up the new files on its next restart, so schedule a `rollout restart deploy/rabbitmq` after renewal.

- [ ] **Step 1: Verify** `grep -rn "guest:guest" deployments apps/ask-aithena-app/src apps/ask-aithena-app/server.js` returns nothing.
- [ ] **Step 2: Commit** (`docs(rabbitmq): runbook; remove guest defaults`).
- [ ] **Step 3: Delete** `/home/schaubnj/rabbitmq-migration-2026-12-09` only after the user confirms everything has run stably for a few days.

---

### Task 11: Handoff document for the polus2 session (Ask Aithena config owner)

Most Ask Aithena deployment config is maintained on **polus2**. This session runs on polus1 and changes the shared cluster directly, so polus2's config files will be stale until they're updated. Without that update, the next apply from polus2 would bring back `guest`, plaintext and the old image.

**Files:**
- Create: `docs/rabbitmq/2026-12-09-polus2-config-handoff.md`

Content (self-contained; the reader hasn't seen this conversation):
- Summary of what changed in the cluster and why (security-scan finding: RabbitMQ default passwords, NodePort 32104).
- For every live object touched (Deployments `box/rabbitmq`, `box/ask-aithena-agent`, `box/ask-aithena-app`; ConfigMaps `box/rabbitmq-config`, `box/rabbitmq-plugins`, `box/ask-aithena-app-config`, `box/aithena-internal-ca`; Services; NetworkPolicy; cert-manager objects; `clinical-aithena/clinical-aithena-api` + its ConfigMap): the exact field-level change, plus the full current manifest exported from the cluster with `status`, `managedFields`, `resourceVersion`, `uid`, `creationTimestamp` and `last-applied` stripped.
- Secrets: names and keys only, **never values**; how `rabbitmq_secrets.py` creates them; note that the polus2 config must reference them rather than embed credentials.
- The `ask-aithena-app` overlay image (`localhost:32000/ask-aithena-app:1.2.1-stompauth.1`): why it exists, where its source is (branch `feat/rabbitmq-auth-tls` in `polusai/aithena`, worktree path on polus1), and what the maintainer must fold into the real 1.2.x source (relay module, `server.js` wiring, `connectHeaders: {}`).
- A checklist for the polus2 session: which of its files to update, how to diff them against the cluster (`kubectl diff -f <file>` should show no changes), and what must not be re-applied from old files.
- Rollback pointers (backup dir on polus1) and the open items (Plane TLS decision, side findings).

- [ ] **Step 1: Export the live manifests** after Task 10, strip the noisy fields, and write the doc.
- [ ] **Step 2: Verify** that `grep -nE "(password|passcode|amqps?://[^:]+:[^@<]+@)" docs/rabbitmq/2026-12-09-polus2-config-handoff.md` shows no secret values (only placeholders such as `<from secret>`).
- [ ] **Step 3: Commit** (`docs(rabbitmq): polus2 config handoff`) and give the user its path, ready to send to the polus2 session.
