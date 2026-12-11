import type { GatewayConfig } from './config';
import type { TargetContainer } from './drivers/types';

type Log = (message: string, ...args: unknown[]) => void;

export interface AuthorizationRequest {
	readonly token: string;
	readonly target: string;
	readonly action: 'session.create';
	readonly driver: string;
	readonly address: string;
	readonly uri: string;
	readonly resource: Record<string, unknown> | null;
}

export interface AuthorizationDecision {
	readonly allow: boolean;
	readonly subject?: string;
	readonly ttlSeconds?: number;
	readonly reason?: string;
}

export interface Authorizer {
	authorize(request: AuthorizationRequest): Promise<AuthorizationDecision>;
}

export class AuthorizationError extends Error {
	constructor(readonly statusCode: number, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'AuthorizationError';
	}
}

const MAX_RESOURCE_BYTES = 16 * 1024;

// Tenant used when authorization is disabled or an allow decision does not
// carry a subject. External authorizers should return a stable subject for
// multi-tenant deployments.
export const DEFAULT_SUBJECT = 'public';

export function createAuthorizer(config: GatewayConfig, log: Log): Authorizer {
	if (!config.authzUrl) {
		log('WARNING: AUTHZ_URL is not set; external authorization is disabled and all targets are allowed');
		return new AllowAllAuthorizer();
	}

	let url: URL;
	try {
		url = new URL(config.authzUrl);
	} catch {
		throw new Error(`Invalid AUTHZ_URL '${config.authzUrl}'.`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`Unsupported AUTHZ_URL protocol '${url.protocol}'; expected http or https.`);
	}
	log(`external authorization enabled (timeout ${config.authzTimeoutMs}ms)`);
	return new HttpAuthorizer(url, config.authzToken, config.authzTimeoutMs);
}

export class AllowAllAuthorizer implements Authorizer {
	async authorize(): Promise<AuthorizationDecision> {
		return { allow: true, subject: DEFAULT_SUBJECT };
	}
}

export class HttpAuthorizer implements Authorizer {
	constructor(
		private readonly url: URL,
		private readonly token: string | undefined,
		private readonly timeoutMs: number,
	) { }

	async authorize(request: AuthorizationRequest): Promise<AuthorizationDecision> {
		const headers: Record<string, string> = { 'content-type': 'application/json' };
		if (this.token) {
			headers.authorization = `Bearer ${this.token}`;
		}

		let response: Response;
		try {
			response = await fetch(this.url, {
				method: 'POST',
				headers,
				body: JSON.stringify(request),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (err) {
			throw new AuthorizationError(503, `authorization service unavailable: ${errorMessage(err)}`, { cause: err });
		}

		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			throw new AuthorizationError(503, `authorization service returned HTTP ${response.status}`);
		}

		let payload: unknown;
		try {
			payload = await response.json();
		} catch (err) {
			throw new AuthorizationError(503, 'authorization service returned invalid JSON', { cause: err });
		}
		return parseDecision(payload);
	}
}

export function describeTarget(container: TargetContainer): Record<string, unknown> | null {
	if (!container.describe) {
		return null;
	}

	let described: unknown;
	try {
		described = container.describe();
	} catch (err) {
		throw new AuthorizationError(503, `target describe() failed: ${errorMessage(err)}`, { cause: err });
	}
	if (described === null || described === undefined) {
		return null;
	}
	if (typeof described !== 'object' || Array.isArray(described)) {
		throw new AuthorizationError(503, 'target describe() must return a JSON object or null');
	}

	let json: string | undefined;
	try {
		json = JSON.stringify(described);
	} catch (err) {
		throw new AuthorizationError(503, `target describe() is not JSON-serializable: ${errorMessage(err)}`, { cause: err });
	}
	if (json === undefined) {
		throw new AuthorizationError(503, 'target describe() is not JSON-serializable');
	}
	if (Buffer.byteLength(json) > MAX_RESOURCE_BYTES) {
		throw new AuthorizationError(503, `target describe() exceeds ${MAX_RESOURCE_BYTES} bytes`);
	}

	const parsed: unknown = JSON.parse(json);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new AuthorizationError(503, 'target describe() must return a JSON object or null');
	}
	return parsed as Record<string, unknown>;
}

function parseDecision(payload: unknown): AuthorizationDecision {
	if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
		throw new AuthorizationError(503, 'authorization service returned an invalid decision');
	}
	const record = payload as Record<string, unknown>;
	if (typeof record.allow !== 'boolean') {
		throw new AuthorizationError(503, "authorization decision is missing boolean 'allow'");
	}

	const reason = typeof record.reason === 'string' && record.reason.trim() ? record.reason.trim() : undefined;
	if (!record.allow) {
		return { allow: false, reason };
	}

	if (record.subject !== undefined && record.subject !== null && typeof record.subject !== 'string') {
		throw new AuthorizationError(503, "authorization decision 'subject' must be a string");
	}
	const subject = typeof record.subject === 'string' ? record.subject.trim() : '';
	return { allow: true, subject: subject || undefined, ttlSeconds: readTtl(record.ttlSeconds), reason };
}

function readTtl(value: unknown): number | undefined {
	if (value === undefined || value === null) {
		return undefined;
	}
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
		throw new AuthorizationError(503, "authorization decision 'ttlSeconds' must be a non-negative number");
	}
	return value > 0 ? value : undefined;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
