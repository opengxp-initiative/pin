// Plain TCP forwarder for the compose `ingress` service (deploy/compose.yml). Docker publishes no port of a container
// that has only internal networks, so the app and the database are published through this process instead. It reads
// nothing, holds no secret and parses no protocol: bytes are copied both ways, so HTTP headers such as the reverse
// proxy's X-Forwarded-For reach the app unchanged.
// Usage: node deploy/ingress-forward.mjs <listenPort>=<host>:<port> ...
import { connect, createServer } from 'node:net';

const routes = process.argv.slice(2).map(parseRoute);
if (!routes.length) fail('usage: ingress-forward.mjs <listenPort>=<host>:<port> ...');
for (const route of routes) listen(route);

function parseRoute(text) {
  const match = /^(\d{1,5})=([a-z0-9.-]+):(\d{1,5})$/.exec(text);
  if (!match) fail(`bad route ${JSON.stringify(text)}`);
  return { listenPort: Number(match[1]), host: match[2], port: Number(match[3]) };
}

function listen({ listenPort, host, port }) {
  // Half-open sockets pass a client's shutdown to the upstream and still deliver the upstream's answer.
  const server = createServer({ allowHalfOpen: true }, client =>
    pipe(client, connect({ host, port, allowHalfOpen: true })),
  );
  server.on('error', error => fail(`listen ${listenPort}: ${error.code ?? error.message}`));
  server.listen(listenPort, '0.0.0.0', () => log('listening', { listenPort, upstream: `${host}:${port}` }));
}

function pipe(client, upstream) {
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  for (const socket of [client, upstream]) {
    socket.setNoDelay(true);
    socket.on('error', close);
    socket.on('close', close);
  }
  client.pipe(upstream).pipe(client);
}

function log(event, fields) {
  console.log(JSON.stringify({ time: new Date().toISOString(), service: 'ingress', event, ...fields }));
}

function fail(message) {
  console.error(JSON.stringify({ time: new Date().toISOString(), service: 'ingress', event: 'fatal', message }));
  process.exit(1);
}
