import { connect } from 'node:net';

// The MCP router lives in the Harmonia process; optional argv[3] binds a connection to a turn token.
const socket = connect(process.argv[2]);
socket.on('error', () => { process.exitCode = 1; process.stdin.destroy(); });
socket.on('close', () => process.stdin.destroy());
if (process.argv[3]) {
  socket.once('connect', () => {
    socket.write(`${JSON.stringify({ harmoniaTurnToken: process.argv[3] })}\n`);
  });
}
process.stdin.pipe(socket);
socket.pipe(process.stdout);
