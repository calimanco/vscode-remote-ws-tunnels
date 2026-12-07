'use strict';
const net = require('node:net');

const port = Number(process.env.PORT || 33701);
const server = net.createServer(socket => {
	socket.on('error', () => { });
	socket.pipe(socket);
});

server.listen(port, '0.0.0.0', () => {
	console.log(`echo target listening on ${port}`);
});
