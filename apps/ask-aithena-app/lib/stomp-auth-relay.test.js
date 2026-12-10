// Run: node --test lib/
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { WebSocket, WebSocketServer } = require('ws');

const { rewriteConnectFrame, createStompAuthRelay } = require('./stomp-auth-relay');

const CREDS = { login: 'svc', passcode: 's3cr3t' };

// ---------------------------------------------------------------- frame rewrite

test('rewrites CONNECT credentials', () => {
    const out = rewriteConnectFrame(
        'CONNECT\naccept-version:1.2\nlogin:guest\npasscode:guest\nhost:/\n\n\0', CREDS);
    assert.match(out, /\nlogin:svc\n/);
    assert.match(out, /\npasscode:s3cr3t\n/);
    assert.doesNotMatch(out, /guest/);
    assert.match(out, /\naccept-version:1\.2\n/);
    assert.match(out, /\nhost:\/\n/);
    assert.ok(out.startsWith('CONNECT\n'));
    assert.ok(out.endsWith('\n\n\0'));
});

test('inserts credentials when absent', () => {
    const out = rewriteConnectFrame('CONNECT\naccept-version:1.2\n\n\0', CREDS);
    assert.match(out, /\nlogin:svc\n/);
    assert.match(out, /\npasscode:s3cr3t\n/);
    assert.ok(out.endsWith('\n\n\0'));
});

test('rewrites STOMP command too', () => {
    const out = rewriteConnectFrame('STOMP\naccept-version:1.2\nlogin:x\npasscode:y\n\n\0', CREDS);
    assert.ok(out.startsWith('STOMP\n'));
    assert.match(out, /\nlogin:svc\n/);
    assert.doesNotMatch(out, /login:x|passcode:y/);
});

test('collapses duplicate login headers', () => {
    const out = rewriteConnectFrame('CONNECT\nlogin:a\nlogin:b\npasscode:x\n\n\0', CREDS);
    assert.equal(out.match(/^login:/gm).length, 1);
    assert.equal(out.match(/^passcode:/gm).length, 1);
    assert.match(out, /^login:svc$/m);
});

test('handles CRLF line endings', () => {
    const out = rewriteConnectFrame('CONNECT\r\nlogin:guest\r\npasscode:guest\r\n\r\n\0', CREDS);
    assert.doesNotMatch(out, /guest/);
    assert.match(out, /login:svc/);
    assert.ok(out.endsWith('\0'));
});

test('leaves other frames untouched', () => {
    const sub = 'SUBSCRIBE\nid:sub-0\ndestination:/exchange/ask-aithena-exchange/session.abc\n\n\0';
    assert.equal(rewriteConnectFrame(sub, CREDS), sub);
    assert.equal(rewriteConnectFrame('\n', CREDS), '\n');
    const send = 'SEND\ndestination:/x\nlogin:guest\n\nbody\0';
    assert.equal(rewriteConnectFrame(send, CREDS), send);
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
    client.send('SUBSCRIBE\nid:0\ndestination:/exchange/ask-aithena-exchange/session.a\n\n\0');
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

test('rejects CONNECT without header terminator', () => {
    assert.throws(() => rewriteConnectFrame('CONNECT\nlogin:guest\npasscode:guest\0', CREDS), /malformed/);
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
            if (text.startsWith('SEND')) {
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
    client.send('SEND\ndestination:/exchange/x/y\n\nhi\0');
    await once(client, 'close');
    assert.deepEqual(got, ['CONNECTED', 'ERROR']);
});
