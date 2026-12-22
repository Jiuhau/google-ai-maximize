import { once } from 'node:events';

// Ports above 1023 that fetch refuses with "bad port". Windows hands them out when its
// dynamic port range starts low, which would leave fetch based MCP clients unable to connect.
export const fetchBlockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenLoopback(server) {
  for (;;) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    if (!fetchBlockedPorts.has(server.address().port)) return;
    await new Promise(resolve => server.close(resolve));
  }
}
