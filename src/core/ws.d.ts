declare module "ws" {
	import type { IncomingMessage, Server as HttpServer } from "node:http";
	type Listener = (...args: unknown[]) => void;
	export interface WebSocketLike {
		readyState: number;
		send(data: string): void;
		close(code?: number, reason?: string): void;
		on(event: "message", listener: (data: unknown) => void): this;
		on(event: "close", listener: () => void): this;
		on(event: "error", listener: (error: Error) => void): this;
	}
	export class WebSocketServer {
		constructor(options: { noServer: true; maxPayload?: number });
		handleUpgrade(request: IncomingMessage, socket: unknown, head: unknown, callback: (ws: WebSocketLike) => void): void;
		close(callback?: () => void): void;
		on(event: "connection", listener: (ws: WebSocketLike, request: IncomingMessage) => void): this;
		on(event: "error", listener: (error: Error) => void): this;
	}
	export function createWebSocketServer(options?: { server: HttpServer; path?: string }): WebSocketServer;
	export class WebSocket {
		static readonly OPEN: number;
		static readonly CONNECTING: number;
		static readonly CLOSED: number;
		constructor(address: string);
		readonly readyState: number;
		send(data: string): void;
		close(code?: number, reason?: string): void;
		on(event: "open", listener: () => void): this;
		on(event: "message", listener: (data: unknown) => void): this;
		on(event: "close", listener: (code?: number, reason?: unknown) => void): this;
		on(event: "error", listener: (error: Error) => void): this;
	}
}
