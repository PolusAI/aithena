// Load environment variables from .env.local (for local development only)
// In production, environment variables come from Kubernetes ConfigMap
try {
    require('dotenv').config({ path: '.env.local' });
} catch (e) {
    // dotenv is not available in production, which is fine
}

const http = require('http');
const { parse } = require('url');
const next = require('next');
const { createStompAuthRelay } = require('./lib/stomp-auth-relay');
const fs = require('fs');
const path = require('path');

// Try to load next.config.js
let nextConfig = {};
try {
    nextConfig = require('./next.config.js');
    console.log('✓ Loaded next.config.js with basePath:', nextConfig.basePath);
} catch (e) {
    console.warn('⚠ Could not load next.config.js:', e.message);
}

// Load runtime configuration
function loadRuntimeConfig() {
    // Try to load from mounted config file in Kubernetes
    const configPath = '/app/config/runtime.json';
    
    try {
        if (fs.existsSync(configPath)) {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            console.log('✓ Runtime config loaded from:', configPath);
            return config;
        }
    } catch (error) {
        console.error('Error reading runtime config file:', error);
    }
    
    // Fallback to environment variables for local development
    console.log('⚠ Using environment variables (config file not found)');
    return {
        appEnv: process.env.APP_ENV || 'production',
        internalApiUrl: process.env.INTERNAL_API_URL || 'http://localhost:8000',
        internalRabbitmqWsUrl: process.env.INTERNAL_RABBITMQ_WS_URL || 'ws://localhost:15674/ws',
        rabbitmqWsUrl: process.env.RUNTIME_RABBITMQ_WS_URL || process.env.NEXT_PUBLIC_RABBITMQ_WS_URL
    };
}

// Load config at startup
const runtimeConfig = loadRuntimeConfig();

// CRITICAL: Set process.env from runtime config so Next.js API routes can access them
process.env.APP_ENV = runtimeConfig.appEnv || process.env.APP_ENV || 'production';
// NODE_ENV is set from the Kubernetes environment, not the runtime config.
// This is crucial for the Next.js server to start correctly with a standalone build.
process.env.INTERNAL_API_URL = runtimeConfig.internalApiUrl || process.env.INTERNAL_API_URL;
process.env.INTERNAL_RABBITMQ_WS_URL = runtimeConfig.internalRabbitmqWsUrl || process.env.INTERNAL_RABBITMQ_WS_URL;

const dev = process.env.NODE_ENV !== 'production';
const hostname = dev ? 'localhost' : '0.0.0.0';
const port = parseInt(process.env.PORT || '3000', 10);

// Initialize Next.js
const app = next({ 
    dev, 
    hostname, 
    port,
    conf: nextConfig 
});
// Next 14.x's custom server attaches its own 'upgrade' listener to the HTTP server on the
// first request and ends every upgrade it does not own, which kills relayed STOMP
// sockets right after the handshake. This server owns all WebSocket upgrades (unknown
// paths are destroyed below; no HMR in production), so mark Next's setup as done.
app.didWebSocketSetup = true;
const handle = app.getRequestHandler();

// Log configuration
console.log('Server configuration:');
console.log('NODE_ENV:', process.env.NODE_ENV);
console.log('APP_ENV:', process.env.APP_ENV);
console.log('Internal API URL:', runtimeConfig.internalApiUrl);
console.log('Internal RabbitMQ WS URL:', runtimeConfig.internalRabbitmqWsUrl);
console.log('Public paths: /api → API proxy, /rabbitmq/ws → STOMP relay');

// Browser <-> RabbitMQ Web-STOMP relay. The browser sends no credentials; the relay
// injects STOMP_LOGIN/STOMP_PASSCODE into the CONNECT frame server-side.
const stompLogin = process.env.STOMP_LOGIN;
const stompPasscode = process.env.STOMP_PASSCODE;
if (!stompLogin || !stompPasscode) {
    if (!dev) {
        throw new Error('STOMP_LOGIN and STOMP_PASSCODE must be set (Secret ask-aithena-app-rabbitmq)');
    }
    console.warn('⚠ STOMP_LOGIN/STOMP_PASSCODE not set; RabbitMQ will reject the STOMP CONNECT');
}
const caFile = process.env.RABBITMQ_CA_FILE;
const stompRelay = createStompAuthRelay({
    upstreamUrl: runtimeConfig.internalRabbitmqWsUrl,
    login: stompLogin || '',
    passcode: stompPasscode || '',
    ca: caFile ? fs.readFileSync(caFile) : undefined,
});
console.log('STOMP relay upstream:', runtimeConfig.internalRabbitmqWsUrl, caFile ? `(CA ${caFile})` : '(system CA)');

app.prepare().then(() => {
    const server = http.createServer(async (req, res) => {
        try {
            const parsedUrl = parse(req.url, true);
            await handle(req, res, parsedUrl);
        } catch (err) {
            console.error('Error occurred handling request:', {
                error: err.message,
                stack: err.stack,
                url: req.url,
                method: req.method
            });
            res.statusCode = 500;
            res.end('Internal Server Error');
        }
    });

    // Handle WebSocket upgrade requests
    server.on('upgrade', function (req, socket, head) {
        const parsedUrl = parse(req.url);
        
        console.log('Upgrade request received for:', parsedUrl.pathname);
        
        // Proxy WebSocket connections to internal RabbitMQ service
        // Handle both direct path and ingress-prefixed path
        if (parsedUrl.pathname === '/rabbitmq/ws' || 
            parsedUrl.pathname === '/askaithena/rabbitmq/ws' ||
            parsedUrl.pathname === '/askaithena/api/rabbitmq/ws' ||
            parsedUrl.pathname.endsWith('/rabbitmq/ws')) {
            // Relay to RabbitMQ with server-side STOMP credentials (no header logging:
            // request headers carry session cookies).
            stompRelay.handleUpgrade(req, socket, head);
        } else {
            console.log('Unknown WebSocket path:', parsedUrl.pathname);
            socket.destroy();
        }
    });

    server.listen(port, hostname, (err) => {
        if (err) throw err;
        console.log(`> Ready on http://${hostname}:${port}`);
        console.log('> Server-side proxy mode: Next.js proxies to internal services');
        console.log(`> Internal API URL: ${runtimeConfig.internalApiUrl}`);
        console.log(`> Internal RabbitMQ WebSocket URL: ${runtimeConfig.internalRabbitmqWsUrl}`);
        console.log('> Client uses fixed paths: /api and /rabbitmq/ws');
    });
});
