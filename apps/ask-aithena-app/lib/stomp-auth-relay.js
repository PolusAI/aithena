'use strict';
/**
 * Server-side STOMP credential injection for the browser -> RabbitMQ Web-STOMP path.
 *
 * The browser opens a WebSocket to this server; the server opens its own WebSocket
 * to RabbitMQ and relays both ways. Everything the browser sends goes through a
 * ClientFrameGate, a stream parser (frames may be split across or packed into
 * WebSocket messages, and may be preceded by heartbeat EOLs, exactly as RabbitMQ
 * parses them) that:
 *   - requires the first frame to be CONNECT/STOMP and rebuilds it from an allowlist
 *     of headers plus the server's STOMP_LOGIN/STOMP_PASSCODE, so RabbitMQ only ever
 *     sees the server's credentials;
 *   - after that, passes only body-less SUBSCRIBE/UNSUBSCRIBE/ACK/NACK/DISCONNECT
 *     frames and heartbeats. SUBSCRIBE must name exactly one concrete session routing
 *     key on ask-aithena-exchange (no wildcards, other exchanges or queues), so one
 *     visitor cannot read every other session's status stream. Anything else (a second CONNECT, SEND, a body, a bare CR)
 *     closes the socket with 1008. A second CONNECT would crash the broker-side
 *     connection and dump the first CONNECT, with the server's passcode, into its log.
 * Size limits bound what an anonymous client can make this process buffer.
 * The credentials never reach the browser.
 */
const { WebSocket, WebSocketServer } = require('ws');

const STOMP_PROTOCOLS = ['v12.stomp', 'v11.stomp', 'v10.stomp'];
const CONNECT_COMMANDS = new Set(['CONNECT', 'STOMP']);
const CONNECT_HEADERS = new Set(['accept-version', 'host', 'heart-beat']);
const CLIENT_COMMANDS = new Set(['SUBSCRIBE', 'UNSUBSCRIBE', 'ACK', 'NACK', 'DISCONNECT']);
// The browser's only destination: /exchange/ask-aithena-exchange/session.<sessionId>,
// sessionId = "session-<ms>-<random base36>" (src/lib/utils.ts generateSessionId).
const SUBSCRIBE_DESTINATION = /^\/exchange\/ask-aithena-exchange\/session\.[A-Za-z0-9_-]{8,128}$/;
const MAX_CLIENT_MESSAGE = 64 * 1024; // one WebSocket message from the browser
const MAX_CLIENT_BUFFER = 16 * 1024; // unterminated frame data held by the gate
const MAX_PENDING = 64 * 1024; // frames held while the upstream connects
const MAX_BUFFERED = 4 * 1024 * 1024; // unsent bytes on either socket

class GateError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

const PRINTABLE = /^[\x20-\x7e]*$/;

/** Parse one frame (without its NUL). Only body-less frames with clean header lines. */
function parseFrame(frame) {
    const lines = frame.split(/\r?\n/);
    const blank = lines.indexOf('');
    if (blank === -1) throw new GateError(1008, 'malformed STOMP frame');
    if (lines.slice(blank + 1).some((l) => l !== '')) throw new GateError(1008, 'frame body not allowed');
    const [command, ...headers] = lines.slice(0, blank);
    for (const h of headers) {
        if (!PRINTABLE.test(h) || h.indexOf(':') < 1) throw new GateError(1008, 'bad header line');
    }
    return { command, headers };
}

const serialize = (command, headers) => [command, ...headers, '', ''].join('\n') + '\0';

class ClientFrameGate {
    /** @param {{login: string, passcode: string}} creds */
    constructor(creds) {
        this.creds = creds;
        this.connected = false;
        this.buf = '';
    }

    /**
     * Feed one WebSocket message; returns the text frames/heartbeats to forward upstream.
     * @throws {GateError} code 1008 (policy) or 1009 (too big)
     */
    push(text) {
        this.buf += text;
        const out = [];
        for (;;) {
            const eols = /^(\r?\n)+/.exec(this.buf);
            if (eols) {
                if (this.connected) out.push(eols[0]);
                this.buf = this.buf.slice(eols[0].length);
            }
            const nul = this.buf.indexOf('\0');
            if (nul === -1) break;
            const { command, headers } = parseFrame(this.buf.slice(0, nul));
            this.buf = this.buf.slice(nul + 1);
            out.push(this.connected ? this.passThrough(command, headers) : this.connect(command, headers));
        }
        if (this.buf.length > MAX_CLIENT_BUFFER) throw new GateError(1009, 'frame too large');
        return out;
    }

    connect(command, headers) {
        if (!CONNECT_COMMANDS.has(command)) throw new GateError(1008, 'expected CONNECT');
        const seen = new Set();
        const kept = headers.filter((h) => {
            const name = h.slice(0, h.indexOf(':'));
            if (!CONNECT_HEADERS.has(name) || seen.has(name)) return false;
            seen.add(name);
            return true;
        });
        this.connected = true;
        return serialize(command, [...kept, `login:${this.creds.login}`, `passcode:${this.creds.passcode}`]);
    }

    passThrough(command, headers) {
        if (!CLIENT_COMMANDS.has(command)) throw new GateError(1008, `${command || 'empty'} frame not allowed`);
        if (command === 'SUBSCRIBE') {
            const dests = headers.filter((h) => h.startsWith('destination:'));
            if (dests.length !== 1 || !SUBSCRIBE_DESTINATION.test(dests[0].slice('destination:'.length))) {
                throw new GateError(1008, 'destination not allowed');
            }
        }
        return serialize(command, headers);
    }
}

// 1005/1006 are reserved (never sent on the wire); report them as 1011.
const relayCloseCode = (code) => (code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1011);

/**
 * @param {{upstreamUrl: string, login: string, passcode: string, ca?: Buffer}} opts
 * @returns {{handleUpgrade(req, socket, head): void, close(): void}}
 */
function createStompAuthRelay({ upstreamUrl, login, passcode, ca }) {
    const creds = { login, passcode };
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_CLIENT_MESSAGE,
        handleProtocols: (offered) => STOMP_PROTOCOLS.find((p) => offered.has(p)) || false,
    });
    const upstreams = new Set();

    function bridge(client) {
        const upstream = new WebSocket(upstreamUrl, client.protocol ? [client.protocol] : [], {
            ...(ca ? { ca } : {}),
            handshakeTimeout: 10000,
        });
        upstreams.add(upstream);
        const gate = new ClientFrameGate(creds);
        const pending = [];
        let pendingBytes = 0;

        const closeClient = (code, reason) => {
            if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
                client.close(relayCloseCode(code), reason);
            }
        };
        const fail = (code, reason) => {
            closeClient(code, reason);
            upstream.terminate();
        };
        const sendUp = (frame) => {
            upstream.send(frame);
            if (upstream.bufferedAmount > MAX_BUFFERED) fail(1013, 'upstream backlog');
        };

        client.on('message', (data) => {
            let frames;
            try {
                frames = gate.push(data.toString('utf8'));
            } catch (err) {
                fail(err.code || 1008, err.code ? err.message : 'bad frame');
                return;
            }
            if (upstream.readyState === WebSocket.OPEN) {
                frames.forEach(sendUp);
                return;
            }
            for (const f of frames) {
                pendingBytes += f.length;
                pending.push(f);
            }
            if (pendingBytes > MAX_PENDING) fail(1013, 'too much data before upstream connected');
        });
        client.on('close', () => {
            if (upstream.readyState === WebSocket.OPEN) upstream.close(1000);
            else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        });
        client.on('error', () => {});

        upstream.on('open', () => {
            pending.splice(0).forEach(sendUp);
        });
        upstream.on('message', (data, isBinary) => {
            if (client.readyState !== WebSocket.OPEN) return;
            client.send(data, { binary: isBinary });
            if (client.bufferedAmount > MAX_BUFFERED) {
                // Slow or stalled reader: drop it rather than buffer without limit.
                client.terminate();
                upstream.close(1000);
            }
        });
        upstream.on('error', (err) => {
            console.error('[stomp-relay] upstream error:', err.code || err.message);
            closeClient(1011, 'upstream error');
        });
        upstream.on('close', (code) => {
            upstreams.delete(upstream);
            closeClient(code, 'upstream closed');
        });
    }

    return {
        handleUpgrade(req, socket, head) {
            wss.handleUpgrade(req, socket, head, bridge);
        },
        close() {
            for (const u of upstreams) u.terminate();
            for (const c of wss.clients) c.terminate();
            wss.close();
        },
    };
}

module.exports = { ClientFrameGate, GateError, createStompAuthRelay, STOMP_PROTOCOLS };
