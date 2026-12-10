// Run: node --test lib/*.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');

const { ClientFrameGate, createStompAuthRelay } = require('./stomp-auth-relay');

const CREDS = { login: 'svc', passcode: 's3cr3t' };
const SVC_CONNECT = 'CONNECT\naccept-version:1.2\nhost:/\nlogin:svc\npasscode:s3cr3t\n\n\0';
const OWN = '/exchange/ask-aithena-exchange/session.session-1765331234567-k3j9x2m1q8z';
const SUB = `SUBSCRIBE\nid:sub-0\ndestination:${OWN}\n\n\0`;

const gateError = (code) => (err) => err.code === code;

// ---------------------------------------------------------------- client frame gate

test('gate rebuilds CONNECT with allowed headers and server credentials', () => {
    const out = new ClientFrameGate(CREDS).push(
        'CONNECT\naccept-version:1.2\nfoo:bar\nlogin:guest\npasscode:guest\nhost:/\nheart-beat:4000,4000\n\n\0');
    assert.deepEqual(out, ['CONNECT\naccept-version:1.2\nhost:/\nheart-beat:4000,4000\nlogin:svc\npasscode:s3cr3t\n\n\0']);
});

test('gate keeps STOMP command and inserts credentials when absent', () => {
    assert.deepEqual(new ClientFrameGate(CREDS).push('STOMP\naccept-version:1.2\n\n\0'),
        ['STOMP\naccept-version:1.2\nlogin:svc\npasscode:s3cr3t\n\n\0']);
});

test('gate keeps only the first of duplicate allowed headers', () => {
    const [out] = new ClientFrameGate(CREDS).push('CONNECT\nhost:/\nhost:evil\n\n\0');
    assert.equal(out, 'CONNECT\nhost:/\nlogin:svc\npasscode:s3cr3t\n\n\0');
});

test('gate: leading EOLs before CONNECT cannot smuggle a login', () => {
    for (const lead of ['\n', '\r\n', '\n\n\r\n']) {
        const out = new ClientFrameGate(CREDS).push(lead + 'CONNECT\nlogin:evil\npasscode:x\n\n\0');
        assert.deepEqual(out, ['CONNECT\nlogin:svc\npasscode:s3cr3t\n\n\0'], JSON.stringify(lead));
    }
});

test('gate: CONNECT split across messages is reassembled and rewritten', () => {
    const g = new ClientFrameGate(CREDS);
    assert.deepEqual(g.push('CONN'), []);
    assert.deepEqual(g.push('ECT\naccept-version:1.2\nhost:/\nlogin:evil\npass'), []);
    assert.deepEqual(g.push('code:x\n\n\0'), [SVC_CONNECT]);
});

test('gate: mixed CRLF/LF cannot move the injected login into the body', () => {
    assert.throws(() => new ClientFrameGate(CREDS).push(
        'CONNECT\r\naccept-version:1.2\nlogin:evil\npasscode:x\n\nbody\r\n\r\n\0'), gateError(1008));
    const [out] = new ClientFrameGate(CREDS).push('CONNECT\r\naccept-version:1.2\nhost:/\r\nlogin:evil\n\r\n\0');
    assert.equal(out, SVC_CONNECT);
});

test('gate forwards frames that follow CONNECT in the same message', () => {
    assert.deepEqual(new ClientFrameGate(CREDS).push('CONNECT\naccept-version:1.2\nhost:/\n\n\0' + SUB), [SVC_CONNECT, SUB]);
});

test('gate rejects a first frame that is not CONNECT/STOMP', () => {
    assert.throws(() => new ClientFrameGate(CREDS).push(SUB), gateError(1008));
});

test('gate rejects a second CONNECT', () => {
    const g = new ClientFrameGate(CREDS);
    g.push('CONNECT\n\n\0');
    assert.throws(() => g.push('CONNECT\nlogin:evil\npasscode:x\n\n\0'), gateError(1008));
    const g2 = new ClientFrameGate(CREDS);
    g2.push('CONNECT\n\n\0');
    assert.throws(() => g2.push('\nSTOMP\n\n\0'), gateError(1008));
});

test('gate allows only subscription frames after CONNECT', () => {
    const g = new ClientFrameGate(CREDS);
    g.push('CONNECT\n\n\0');
    assert.deepEqual(g.push(SUB), [SUB]);
    assert.deepEqual(g.push('UNSUBSCRIBE\nid:sub-0\n\n\0'), ['UNSUBSCRIBE\nid:sub-0\n\n\0']);
    assert.deepEqual(g.push('ACK\nid:1\n\n\0'), ['ACK\nid:1\n\n\0']);
    assert.deepEqual(g.push('NACK\nid:1\n\n\0'), ['NACK\nid:1\n\n\0']);
    assert.deepEqual(g.push('DISCONNECT\nreceipt:9\n\n\0'), ['DISCONNECT\nreceipt:9\n\n\0']);
    assert.deepEqual(g.push('DISCONNECT\n\n\0'), ['DISCONNECT\n\n\0']);
    assert.throws(() => g.push('SEND\ndestination:/exchange/x/y\n\nhi\0'), gateError(1008));
});

test('gate allows SUBSCRIBE only to a single concrete session routing key', () => {
    const connected = () => { const g = new ClientFrameGate(CREDS); g.push('CONNECT\n\n\0'); return g; };
    assert.deepEqual(connected().push(SUB), [SUB]);
    for (const dest of [
        '/exchange/ask-aithena-exchange/#',
        '/exchange/ask-aithena-exchange/session.*',
        '/exchange/ask-aithena-exchange/session.#',
        '/exchange/ask-aithena-exchange/session.session-1765331234567-k3j9x2m1q8z.#',
        '/exchange/ask-aithena-exchange/session.ab',
        '/exchange/ask-aithena-exchange/session.session\\c1765331234567',
        '/exchange/clinical-aithena-exchange/session.session-1765331234567-k3j9x2m1q8z',
        '/amq/queue/ask-aithena-queue',
        '/queue/stomp-subscription-abc',
        '/topic/session.session-1765331234567-k3j9x2m1q8z',
    ]) {
        assert.throws(() => connected().push(`SUBSCRIBE\nid:1\ndestination:${dest}\n\n\0`), gateError(1008), dest);
    }
    assert.throws(() => connected().push('SUBSCRIBE\nid:1\n\n\0'), gateError(1008), 'missing destination');
    assert.throws(() => connected().push(`SUBSCRIBE\nid:1\ndestination:${OWN}\ndestination:/exchange/ask-aithena-exchange/#\n\n\0`),
        gateError(1008), 'duplicate destination');
});

test('gate rejects bodies, bare CR, header lines without colon, missing terminator', () => {
    const connected = () => { const g = new ClientFrameGate(CREDS); g.push('CONNECT\n\n\0'); return g; };
    assert.throws(() => connected().push('SUBSCRIBE\nid:1\n\nbody\0'), gateError(1008));
    assert.throws(() => connected().push('SUBSCRIBE\nid:1\rlogin:evil\n\n\0'), gateError(1008));
    assert.throws(() => connected().push('SUBSCRIBE\nnocolon\n\n\0'), gateError(1008));
    assert.throws(() => new ClientFrameGate(CREDS).push('CONNECT\nlogin:guest\npasscode:guest\0'), gateError(1008));
    assert.throws(() => new ClientFrameGate(CREDS).push('CONNECT\nhost:é\n\n\0'), gateError(1008));
});

test('gate forwards heartbeats only after CONNECT', () => {
    const g = new ClientFrameGate(CREDS);
    assert.deepEqual(g.push('\n'), []);
    g.push('CONNECT\n\n\0');
    assert.deepEqual(g.push('\n'), ['\n']);
    assert.deepEqual(g.push('\r\n\n'), ['\r\n\n']);
});

test('gate rejects an unterminated frame larger than the buffer limit', () => {
    assert.throws(() => new ClientFrameGate(CREDS).push('CONNECT\nhost:' + 'a'.repeat(20000)), gateError(1009));
});

// ---------------------------------------------------------------- relay

async function startUpstream({ delayMs = 0 } = {}) {
    const received = [];
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (set) => [...set][0] });
    server.on('upgrade', (req, socket, head) => {
        setTimeout(() => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)), delayMs);
    });
    wss.on('connection', (ws) => {
        ws.on('message', (data, isBinary) => {
            received.push({ text: data.toString('utf8'), isBinary, protocol: ws.protocol });
            if (data.toString('utf8').startsWith('CONNECT')) ws.send('CONNECTED\nversion:1.2\n\n\0');
        });
        ws.on('close', () => received.push({ closed: true }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `ws://127.0.0.1:${server.address().port}/ws`;
    return {
        url, received,
        close: () => { for (const c of wss.clients) c.terminate(); wss.close(); server.close(); },
    };
}

async function startRelay(upstreamUrl) {
    const relay = createStompAuthRelay({ upstreamUrl, ...CREDS });
    const server = http.createServer();
    server.on('upgrade', (req, socket, head) => relay.handleUpgrade(req, socket, head));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        url: `ws://127.0.0.1:${server.address().port}/rabbitmq/ws`,
        close: () => { relay.close(); server.close(); },
    };
}

const waitFor = async (pred, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (pred()) return; await new Promise((r) => setTimeout(r, 20)); }
    throw new Error('timed out waiting for condition');
};

test('relay injects creds upstream', async (t) => {
    const up = await startUpstream();
    const relay = await startRelay(up.url);
    t.after(() => { relay.close(); up.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp', 'v11.stomp']);
    await once(client, 'open');
    assert.equal(client.protocol, 'v12.stomp');
    client.send('CONNECT\naccept-version:1.2\nlogin:guest\npasscode:guest\n\n\0');
    const [reply] = await once(client, 'message');
    assert.equal(reply.toString(), 'CONNECTED\nversion:1.2\n\n\0');

    const first = up.received[0];
    assert.match(first.text, /\nlogin:svc\n/);
    assert.doesNotMatch(first.text, /guest/);
    assert.equal(first.protocol, 'v12.stomp');
    client.close();
});

test('queues frames sent before upstream opens', async (t) => {
    const up = await startUpstream({ delayMs: 200 });
    const relay = await startRelay(up.url);
    t.after(() => { relay.close(); up.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp']);
    await once(client, 'open');
    client.send('CONNECT\naccept-version:1.2\nlogin:guest\npasscode:guest\n\n\0');
    client.send(SUB);
    await waitFor(() => up.received.length >= 2);
    assert.match(up.received[0].text, /^CONNECT\n/);
    assert.match(up.received[0].text, /login:svc/);
    assert.match(up.received[1].text, /^SUBSCRIBE\n/);
    client.close();
});

test('upstream unreachable closes client with 1011', async (t) => {
    const relay = await startRelay('ws://127.0.0.1:1/ws');
    t.after(() => relay.close());

    const client = new WebSocket(relay.url, ['v12.stomp']);
    client.on('error', () => {});
    const start = Date.now();
    const [code] = await once(client, 'close');
    assert.equal(code, 1011);
    assert.ok(Date.now() - start < 2000);
});

test('client close closes upstream', async (t) => {
    const up = await startUpstream();
    const relay = await startRelay(up.url);
    t.after(() => { relay.close(); up.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp']);
    await once(client, 'open');
    client.send('CONNECT\naccept-version:1.2\n\n\0');
    await once(client, 'message');
    client.close();
    await waitFor(() => up.received.some((r) => r.closed));
});

test('upstream close closes client', async (t) => {
    const up = await startUpstream();
    const relay = await startRelay(up.url);
    t.after(() => relay.close());

    const client = new WebSocket(relay.url, ['v12.stomp']);
    await once(client, 'open');
    client.send('CONNECT\naccept-version:1.2\n\n\0');
    await once(client, 'message');
    up.close();
    const [code] = await once(client, 'close');
    assert.ok(code >= 1000);
});

test('relay closes client with 1008 on malformed CONNECT and forwards nothing', { timeout: 3000 }, async (t) => {
    const up = await startUpstream();
    const relay = await startRelay(up.url);
    t.after(() => { relay.close(); up.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp']);
    await once(client, 'open');
    await new Promise((r) => setTimeout(r, 50)); // upstream open
    client.send('CONNECT\nlogin:guest\npasscode:guest\0');
    const [code] = await once(client, 'close');
    assert.equal(code, 1008);
    assert.ok(!up.received.some((r) => r.text && r.text.includes('guest')));
});

test('delivers an upstream ERROR frame sent right before upstream closes', { timeout: 3000 }, async (t) => {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (set) => [...set][0] });
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws)));
    wss.on('connection', (ws) => {
        ws.on('message', (data) => {
            const text = data.toString();
            if (text.startsWith('CONNECT')) ws.send('CONNECTED\nversion:1.2\n\n\0');
            if (text.startsWith('SUBSCRIBE')) {
                ws.send('ERROR\nmessage:access_refused\n\n\0');
                ws.close(1000);
            }
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const relay = await startRelay(`ws://127.0.0.1:${server.address().port}/ws`);
    t.after(() => { relay.close(); wss.close(); server.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp']);
    const got = [];
    client.on('message', (d) => got.push(d.toString().split('\n')[0]));
    await once(client, 'open');
    client.send('CONNECT\naccept-version:1.2\n\n\0');
    await waitFor(() => got.includes('CONNECTED'));
    client.send(SUB);
    await once(client, 'close');
    assert.deepEqual(got, ['CONNECTED', 'ERROR']);
});

// ---------------------------------------------------------------- relay: bypass + abuse

async function connectedPair(t) {
    const up = await startUpstream();
    const relay = await startRelay(up.url);
    t.after(() => { relay.close(); up.close(); });
    const client = new WebSocket(relay.url, ['v12.stomp']);
    client.on('error', () => {});
    await once(client, 'open');
    return { up, client };
}

for (const [name, parts] of [
    ['leading LF', ['\nCONNECT\naccept-version:1.2\nlogin:evil\npasscode:x\n\n\0']],
    ['split across messages', ['CONN', 'ECT\naccept-version:1.2\nlogin:evil\npasscode:x\n\n\0']],
]) {
    test(`relay: ${name} CONNECT reaches upstream only with server credentials`, { timeout: 3000 }, async (t) => {
        const { up, client } = await connectedPair(t);
        for (const p of parts) client.send(p);
        const [reply] = await once(client, 'message');
        assert.match(reply.toString(), /^CONNECTED/);
        const texts = up.received.filter((r) => r.text).map((r) => r.text);
        assert.equal(texts.length, 1);
        assert.match(texts[0], /^CONNECT\n(.*\n)*login:svc\npasscode:s3cr3t\n\n\0$/);
        assert.doesNotMatch(texts.join(), /evil/);
        client.close();
    });
}

test('relay: second CONNECT closes client 1008 and is not forwarded', { timeout: 3000 }, async (t) => {
    const { up, client } = await connectedPair(t);
    client.send('CONNECT\naccept-version:1.2\n\n\0');
    await once(client, 'message');
    client.send('CONNECT\nlogin:evil\npasscode:x\n\n\0');
    const [code] = await once(client, 'close');
    assert.equal(code, 1008);
    assert.doesNotMatch(up.received.filter((r) => r.text).map((r) => r.text).join(), /evil/);
});

test('relay: oversized client message closes with 1009', { timeout: 3000 }, async (t) => {
    const { up, client } = await connectedPair(t);
    client.send('CONNECT\n\n\0');
    await once(client, 'message');
    client.send('SUBSCRIBE\nid:' + 'x'.repeat(70 * 1024) + '\n\n\0');
    const [code] = await once(client, 'close');
    assert.equal(code, 1009);
    assert.ok(!up.received.some((r) => r.text && r.text.startsWith('SUBSCRIBE')));
});

test('relay: slow consumer is cut off instead of buffering without limit', { timeout: 5000 }, async (t) => {
    const server = http.createServer();
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (set) => [...set][0] });
    let upClosed = false;
    server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws)));
    wss.on('connection', (ws) => {
        ws.on('close', () => { upClosed = true; });
        ws.on('message', (d) => {
            if (!d.toString().startsWith('CONNECT')) return;
            ws.send('CONNECTED\nversion:1.2\n\n\0');
            const chunk = 'MESSAGE\ndestination:/x\n\n' + 'y'.repeat(256 * 1024) + '\0';
            let n = 0;
            const pump = () => { if (n++ < 64 && ws.readyState === WebSocket.OPEN) { ws.send(chunk); setImmediate(pump); } };
            pump();
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const relay = await startRelay(`ws://127.0.0.1:${server.address().port}/ws`);
    t.after(() => { relay.close(); for (const c of wss.clients) c.terminate(); wss.close(); server.close(); });

    const client = new WebSocket(relay.url, ['v12.stomp']);
    client.on('error', () => {});
    await once(client, 'open');
    client.send('CONNECT\n\n\0');
    client._socket.pause(); // never read: relay must not buffer 16 MiB for us
    await waitFor(() => upClosed, 4000);
});
