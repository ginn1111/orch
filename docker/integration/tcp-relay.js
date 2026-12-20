// Forwards every connection on <listen host>:<listen port> to <target host>:<target port>. The entrypoint uses it twice:
//   - the Inbox: Plannotator binds it to 127.0.0.1 on a port it picks each time, which nothing outside the container can reach; a relay on
//     0.0.0.0:19400, which compose publishes on the host's 127.0.0.1, forwards to it;
//   - host services (INTEGRATION_HOST_PORTS): a relay on the container's 127.0.0.1:<port> forwards to host.docker.internal:<port>, so tools
//     whose mounted config names localhost (omp's model provider, say) reach the host's service.
// Usage: node tcp-relay.js <listen host> <listen port> <target host> <target port>
import { connect, createServer } from 'node:net';

const [listenHost, listenPort, targetHost, targetPort] = process.argv.slice(2);
if (!listenHost || !(Number(listenPort) > 0) || !targetHost || !(Number(targetPort) > 0)) {
  console.error('usage: node tcp-relay.js <listen host> <listen port> <target host> <target port>');
  process.exit(2);
}

createServer((client) => {
  const target = connect(Number(targetPort), targetHost);
  client.pipe(target).pipe(client);
  client.on('error', () => target.destroy());
  target.on('error', () => client.destroy());
}).listen(Number(listenPort), listenHost);
