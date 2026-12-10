'use strict';
/**
 * Server-side STOMP credential injection for the browser -> RabbitMQ Web-STOMP path.
 *
 * The browser opens a WebSocket to this server (any credentials it sends are
 * discarded); the server opens its own WebSocket to RabbitMQ and relays frames
 * both ways, rewriting every CONNECT/STOMP frame so that RabbitMQ only ever sees
 * the server's credentials (STOMP_LOGIN / STOMP_PASSCODE). The credentials never
 * reach the browser.
 */
const { WebSocket, WebSocketServer } = require('ws');

const STOMP_PROTOCOLS = ['v12.stomp', 'v11.stomp', 'v10.stomp'];
const CONNECT_RE = /^(CONNECT|STOMP)(\r?\n)/;

/**
 * Replace the login/passcode headers of a CONNECT or STOMP frame.
 * Any other frame is returned unchanged.
 * @param {string} data  one STOMP frame
 * @param {{login: string, passcode: string}} creds
 * @returns {string}
 * @throws {Error} for a CONNECT/STOMP frame without a header terminator
 */
function rewriteConnectFrame(data, { login, passcode }) {
    const m = CONNECT_RE.exec(data);
    if (!m) return data;
    const [, command, eol] = m;
    const headerEnd = data.indexOf(eol + eol, command.length);
    if (headerEnd === -1) throw new Error('malformed STOMP CONNECT frame');
    const kept = data
        .slice(command.length + eol.length, headerEnd)
        .split(eol)
        .filter((line) => line !== '' && !/^(login|passcode):/i.test(line));
    const headers = [...kept, `login:${login}`, `passcode:${passcode}`];
    const body = data.slice(headerEnd + 2 * eol.length);
    return command + eol + headers.join(eol) + eol + eol + body;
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
        handleProtocols: (offered) => STOMP_PROTOCOLS.find((p) => offered.has(p)) || false,
    });
    const upstreams = new Set();

    function bridge(client) {
        const upstream = new WebSocket(upstreamUrl, client.protocol ? [client.protocol] : [], {
            ...(ca ? { ca } : {}),
            handshakeTimeout: 10000,
        });
        upstreams.add(upstream);
        const pending = [];

        const closeClient = (code, reason) => {
            if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
                client.close(relayCloseCode(code), reason);
            }
        };
        const forward = (data, isBinary) => {
            let out = data;
            const text = data.toString('utf8');
            if (CONNECT_RE.test(text)) {
                try {
                    out = Buffer.from(rewriteConnectFrame(text, creds), 'utf8');
                } catch (err) {
                    closeClient(1008, 'malformed CONNECT');
                    upstream.terminate();
                    return;
                }
            }
            upstream.send(out, { binary: isBinary });
        };

        client.on('message', (data, isBinary) => {
            if (upstream.readyState === WebSocket.OPEN) forward(data, isBinary);
            else pending.push([data, isBinary]);
        });
        client.on('close', () => {
            if (upstream.readyState === WebSocket.OPEN) upstream.close(1000);
            else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
        });
        client.on('error', () => {});

        upstream.on('open', () => {
            for (const [data, isBinary] of pending.splice(0)) forward(data, isBinary);
        });
        upstream.on('message', (data, isBinary) => {
            if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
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

module.exports = { rewriteConnectFrame, createStompAuthRelay, STOMP_PROTOCOLS };
