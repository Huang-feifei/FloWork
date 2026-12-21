/** 局域网远程访问：设备配对与移动网页控制台。外网中继/桌面画面控制在后续阶段接入。 */
export interface RemoteDeviceInfo {
	id: string;
	name: string;
	createdAt: number;
	lastSeenAt?: number;
	online: boolean;
	allowDesktop: boolean;
}

export interface RemotePairingInfo {
	code: string;
	password: string;
	expiresAt: number;
	pairingUrl?: string;
	/** 外网中继配对链接（仅在配置中继地址后生成） */
	relayPairingUrl?: string;
	/** 局域网配对链接二维码（data URL） */
	qrDataUrl?: string;
	/** 外网中继配对链接二维码（data URL） */
	relayQrDataUrl?: string;
}

export interface RemoteAccessState {
	enabled: boolean;
	port: number;
	lanUrls: string[];
	pairing: RemotePairingInfo | null;
	devices: RemoteDeviceInfo[];
	/** 当前主机是否支持屏幕查看与键鼠控制（目前 Windows 桌面版） */
	desktopSupported: boolean;
	/** 自托管中继配置与连接状态 */
	relayEnabled: boolean;
	relayUrl: string;
	relayRoom: string;
	relayConnected: boolean;
	relayError?: string;
	error?: string;
}

export interface RemoteScreenFrame {
	dataBase64: string;
	mimeType: "image/jpeg" | "image/png";
	width: number;
	height: number;
	/** 主屏在桌面坐标系中的逻辑边界（DIP） */
	screenBounds: { x: number; y: number; width: number; height: number };
}

export type RemoteInputEvent =
	| { type: "mouse_move"; x: number; y: number }
	| { type: "mouse_click"; x: number; y: number; button: "left" | "right"; count: 1 | 2 }
	| { type: "wheel"; delta: number }
	| { type: "key"; key: string }
	| { type: "text"; text: string };

export interface RemoteAccessMethods {
	"remote.status": { params: undefined; result: RemoteAccessState };
	"remote.enable": { params: { enabled: boolean; port?: number }; result: RemoteAccessState };
	"remote.pairing.refresh": { params: undefined; result: RemoteAccessState };
	"remote.device.update": { params: { id: string; name?: string; allowDesktop?: boolean }; result: RemoteAccessState };
	"remote.device.remove": { params: { id: string }; result: RemoteAccessState };
	"remote.relay.configure": { params: { enabled: boolean; url?: string }; result: RemoteAccessState };
}
