import { WebSocket } from 'ws';

// A ping is sent every interval; if the peer has not answered the previous
// ping by the next tick, the tunnel is terminated. With the default interval
// a dead client is detected within roughly two intervals (60s).
export const WS_HEARTBEAT_INTERVAL_MS = 30_000;

export function attachHeartbeat(ws: WebSocket, intervalMs = WS_HEARTBEAT_INTERVAL_MS): () => void {
	let alive = true;
	let cleaned = false;

	const onPong = () => {
		alive = true;
	};

	const cleanup = () => {
		if (cleaned) {
			return;
		}
		cleaned = true;
		clearInterval(timer);
		ws.removeListener('pong', onPong);
	};

	const terminate = () => {
		cleanup();
		try {
			ws.terminate();
		} catch {
			// already closed
		}
	};

	ws.on('pong', onPong);
	const timer = setInterval(() => {
		if (!alive) {
			terminate();
			return;
		}
		if (ws.readyState !== WebSocket.OPEN) {
			terminate();
			return;
		}
		alive = false;
		try {
			ws.ping();
		} catch {
			terminate();
		}
	}, intervalMs);
	timer.unref();
	ws.once('close', cleanup);
	return cleanup;
}
