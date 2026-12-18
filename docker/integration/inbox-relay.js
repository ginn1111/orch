// Relays the container's Inbox to the host. Plannotator binds the Inbox to 127.0.0.1 on a port it picks each time, which nothing outside
// the container can reach; this listens on 0.0.0.0:<listen port>, which compose publishes on the host's 127.0.0.1, and forwards each
// connection to 127.0.0.1:<inbox port>. Usage: node inbox-relay.js <listen port> <inbox port>
import { connect, createServer } from 'node:net';

const [listenPort, inboxPort] = process.argv.slice(2).map(Number);
if (!(listenPort > 0) || !(inboxPort > 0)) {
  console.error('usage: node inbox-relay.js <listen port> <inbox port>');
  process.exit(2);
}

createServer((client) => {
  const inbox = connect(inboxPort, '127.0.0.1');
  client.pipe(inbox).pipe(client);
  client.on('error', () => inbox.destroy());
  inbox.on('error', () => client.destroy());
}).listen(listenPort, '0.0.0.0');
