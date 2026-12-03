/** Only definitions are persisted; runtime status belongs to the backend process. */
export const PORT_FORWARD_BIND_HOST = "127.0.0.1";

export type PortForwardInput = {
	name: string;
	hostId: string;
	listenPort: number;
} & (
	| { kind: "local"; destinationHost: string; destinationPort: number }
	| { kind: "dynamic" }
);

export type PortForwardDefinition = PortForwardInput & { id: string; createdAt: number };
export type PortForwardStatus = "stopped" | "starting" | "running" | "stopping" | "failed" | "disconnected";
export type PortForward = PortForwardDefinition & { status: PortForwardStatus; error?: string };

export interface PortForwardMethods {
	"forwards.list": { params: undefined; result: PortForward[] };
	"forwards.create": { params: { input: PortForwardInput }; result: PortForward };
	"forwards.remove": { params: { id: string }; result: null };
	"forwards.start": { params: { id: string }; result: PortForward };
	"forwards.stop": { params: { id: string }; result: PortForward };
}
