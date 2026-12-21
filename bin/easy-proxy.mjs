#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../src/config-store.mjs';
import { RateLimiter, RequestLogBuffer } from '../src/rate-limiter.mjs';
import { createManagementHandlers } from '../src/api-routes.mjs';
import { startGatewayServer } from '../src/gateway-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice(7);
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice(7));
    } else if (arg === '--config' && argv[i + 1]) {
      opts.config = argv[++i];
    } else if (arg.startsWith('--config=')) {
      opts.config = arg.slice(9);
    }
  }
  return opts;
}

async function readVersion() {
  try {
    const pkg = JSON.parse(await readFile(path.resolve(HERE, '..', 'package.json'), 'utf8'));
    return pkg.version || '0.1.0';
  } catch {
    return '0.1.0';
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log([
    'Usage: easy-proxy [options]',
    '',
    'Options:',
    '  --host <addr>     Override bind host (default: config or 127.0.0.1)',
    '  --port <num>      Override bind port (default: config or 18080)',
    '  --config <path>   Path to config.json (default: ~/.dsh/easy-proxy/config.json)',
    '  -h, --help        Show this help'
  ].join('\n'));
  process.exit(0);
}

const version = await readVersion();
const configStore = new ConfigStore({ configPath: args.config });
await configStore.load();

const rateLimiter = new RateLimiter();
const logBuffer = new RequestLogBuffer({ maxEntries: 100 });
rateLimiter.syncApis(configStore.getConfig().apis);

configStore.onChange((snapshot) => {
  rateLimiter.syncApis(snapshot.apis);
});

let handle = null;
const gwState = () => (handle
  ? { status: 'ready', listenUrl: handle.listenUrl, host: handle.host, port: handle.port, error: null }
  : { status: 'stopped', listenUrl: '', host: '', port: 0, error: null });

const mgmt = createManagementHandlers({
  configStore,
  rateLimiter,
  logBuffer,
  version,
  getGatewayState: gwState,
  getDshState: () => ({ llmRegistered: false, skillRegistered: false, subagentSelection: null }),
  onGatewayConfigChange: async (nextGw) => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (nextGw.enabled !== false) {
      handle = await startGatewayServer({
        configStore,
        rateLimiter,
        logBuffer,
        version,
        standaloneUi: true,
        managementHandler: mgmt.nodeHandler,
        host: nextGw.host,
        port: nextGw.port,
        autoPort: nextGw.autoPort
      });
      console.log(`[easy-proxy] restarted at ${handle.listenUrl}`);
    }
  }
});

handle = await startGatewayServer({
  configStore,
  rateLimiter,
  logBuffer,
  version,
  standaloneUi: true,
  managementHandler: mgmt.nodeHandler,
  host: args.host,
  port: args.port
});

console.log(`[easy-proxy] v${version} listening at ${handle.listenUrl}`);
console.log(`[easy-proxy] config: ${configStore.configPath}`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  rateLimiter.dispose();
  if (handle) await handle.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
