import { once } from 'node:events';

const notification = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'x'.repeat(1024 * 1024) } })}\n`;

for (let sent = 0; sent < Number(process.argv[2]); sent += 1) {
  if (!process.stdout.write(notification)) await once(process.stdout, 'drain');
}
