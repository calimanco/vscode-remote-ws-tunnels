export default {
	driver: {
		kind: 'docker',
		configs: {
			docker: { socket: '/var/run/docker.sock' },
		},
	},
	port: 8080,
	publicUrl: 'ws://localhost:18080',
	targetPort: 33701,
	serverCacheDir: '/var/cache/remote-ws-tunnels/servers',
	prepareCommand: 'nohup node /opt/echo-server.js >/tmp/echo.log 2>&1 &',
	readyTimeoutMs: 10000,
};
