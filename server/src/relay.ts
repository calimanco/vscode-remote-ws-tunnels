import net from 'node:net';
import { WebSocket } from 'ws';
import type { RawData } from 'ws';

type Log = (message: string, ...args: unknown[]) => void;

export function relayWebSocket(ws: WebSocket, host: string, port: number, log: Log, onFinished?: () => void): void {
	const socket = net.createConnection({ host, port });
	socket.setNoDelay(true);
	// Detect a dead target host/network at the OS level. This does not detect a
	// hung application process whose kernel still acknowledges TCP.
	socket.setKeepAlive(true, 30_000);

	let connected = false;
	let finished = false;
	const pending: Buffer[] = [];

	const finish = () => {
		if (!finished) {
			finished = true;
			onFinished?.();
		}
	};
	const closeSocket = () => {
		if (!socket.destroyed) {
			socket.destroy();
		}
	};
	const closeWebSocket = (code: number, reason: string) => {
		if (ws.readyState === WebSocket.OPEN) {
			ws.close(code, reason);
		}
	};

	ws.on('message', (data: RawData) => {
		const buffer = toBuffer(data);
		if (!connected) {
			pending.push(buffer);
			return;
		}
		if (!socket.write(buffer)) {
			ws.pause();
			socket.once('drain', () => ws.resume());
		}
	});

	socket.on('connect', () => {
		connected = true;
		for (const buffer of pending) {
			socket.write(buffer);
		}
		pending.length = 0;
	});
	socket.on('data', (chunk: Buffer) => {
		if (ws.readyState === WebSocket.OPEN) {
			ws.send(chunk, { binary: true });
		}
	});
	socket.on('error', (err) => {
		finish();
		log(`target connection error: ${err.message}`);
		closeWebSocket(1011, 'target connection error');
	});
	socket.on('close', () => {
		finish();
		closeWebSocket(1000, 'target closed');
	});
	ws.on('close', () => {
		finish();
		closeSocket();
	});
	ws.on('error', () => {
		finish();
		closeSocket();
	});
}

function toBuffer(data: RawData): Buffer {
	if (Buffer.isBuffer(data)) {
		return data;
	}
	if (Array.isArray(data)) {
		return Buffer.concat(data);
	}
	return Buffer.from(data);
}
