import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Writable } from "node:stream";
import { desktopCapturer, screen } from "electron";
import type { RemoteInputEvent, RemoteScreenFrame } from "@shared/remote";

type HelperProcess = ChildProcessByStdio<Writable, null, null>;

const KEY_CODES: Record<string, number> = {
	Enter: 0x0d, Backspace: 0x08, Tab: 0x09, Escape: 0x1b, Delete: 0x2e,
	ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
	Home: 0x24, End: 0x23, PageUp: 0x21, PageDown: 0x22, Space: 0x20,
};

const POWERSHELL_SCRIPT = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class FwRemoteInput {
	[DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
	[DllImport("user32.dll")] static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
	[DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
	[StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
	[StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
	[StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }
	[DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
	public static void Move(int x, int y) { SetCursorPos(x, y); }
	public static void Click(int x, int y, bool right, int count) {
		SetCursorPos(x, y);
		uint down = right ? 0x0008u : 0x0002u;
		uint up = right ? 0x0010u : 0x0004u;
		for (int i = 0; i < count; i++) { mouse_event(down, 0, 0, 0, UIntPtr.Zero); mouse_event(up, 0, 0, 0, UIntPtr.Zero); }
	}
	public static void Wheel(int delta) { mouse_event(0x0800u, 0, 0, delta, UIntPtr.Zero); }
	public static void Key(byte vk) { keybd_event(vk, 0, 0, UIntPtr.Zero); keybd_event(vk, 0, 2, UIntPtr.Zero); }
	public static void Text(string text) {
		int size = Marshal.SizeOf(typeof(INPUT));
		foreach (char c in text) {
			INPUT[] down = { new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = 0x0004 } } } };
			INPUT[] up = { new INPUT { type = 1, u = new INPUTUNION { ki = new KEYBDINPUT { wScan = (ushort)c, dwFlags = 0x0006 } } } };
			SendInput(1, down, size);
			SendInput(1, up, size);
		}
	}
}
"@
while (($line = [Console]::In.ReadLine()) -ne $null) {
	try {
		$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
		$cmd = $json | ConvertFrom-Json
		switch ($cmd.op) {
			'move' { [FwRemoteInput]::Move([int]$cmd.x, [int]$cmd.y) }
			'click' { [FwRemoteInput]::Click([int]$cmd.x, [int]$cmd.y, [bool]$cmd.right, [int]$cmd.count) }
			'wheel' { [FwRemoteInput]::Wheel([int]$cmd.delta) }
			'key' { [FwRemoteInput]::Key([byte]$cmd.vk) }
			'text' { [FwRemoteInput]::Text([string]$cmd.text) }
		}
	} catch { }
}
`;

/** Windows 桌面远程控制：Electron 抓屏 + 常驻 PowerShell/C# 注入鼠标键盘。 */
export class RemoteDesktopController {
	readonly supported = process.platform === "win32";
	private helper: HelperProcess | undefined;
	private helperUnavailable = false;

	private ensureHelper(): HelperProcess {
		if (this.helper && !this.helper.killed && this.helper.exitCode === null) return this.helper;
		if (this.helperUnavailable) throw new Error("远程输入助手无法启动，请检查 Windows PowerShell。");
		const encoded = Buffer.from(POWERSHELL_SCRIPT, "utf16le").toString("base64");
		const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
			windowsHide: true,
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.once("error", () => { this.helperUnavailable = true; if (this.helper === child) this.helper = undefined; });
		child.once("exit", () => { if (this.helper === child) this.helper = undefined; });
		child.stdin.on("error", () => undefined);
		this.helper = child;
		return child;
	}

	private send(command: Record<string, unknown>): void {
		const child = this.ensureHelper();
		const line = Buffer.from(JSON.stringify(command), "utf8").toString("base64");
		try { child.stdin.write(`${line}\n`); } catch { this.helperUnavailable = true; this.helper = undefined; throw new Error("远程输入助手连接失败。"); }
	}

	async capture(): Promise<RemoteScreenFrame> {
		if (!this.supported) throw new Error("当前平台暂不支持远程桌面画面。");
		const display = screen.getPrimaryDisplay();
		const bounds = display.bounds;
		const maxWidth = 1024;
		const targetWidth = Math.max(320, Math.min(maxWidth, bounds.width));
		const targetHeight = Math.max(200, Math.round((targetWidth * bounds.height) / Math.max(1, bounds.width)));
		const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: targetWidth, height: targetHeight } });
		if (!sources.length) throw new Error("没有可捕获的屏幕。");
		const source = sources.find((item) => item.display_id === String(display.id)) ?? sources[0];
		if (!source) throw new Error("没有可捕获的屏幕。");
		const image = source.thumbnail;
		const size = image.getSize();
		if (!size.width || !size.height) throw new Error("屏幕画面为空。");
		return {
			dataBase64: image.toJPEG(62).toString("base64"),
			mimeType: "image/jpeg",
			width: size.width,
			height: size.height,
			screenBounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
		};
	}

	async inject(event: RemoteInputEvent): Promise<void> {
		if (!this.supported) throw new Error("当前平台暂不支持远程键鼠控制。");
		const bounds = screen.getPrimaryDisplay().bounds;
		const point = (x: number, y: number) => ({ x: Math.round(bounds.x + Math.max(0, Math.min(1, x)) * Math.max(1, bounds.width - 1)), y: Math.round(bounds.y + Math.max(0, Math.min(1, y)) * Math.max(1, bounds.height - 1)) });
		if (event.type === "mouse_move") {
			const p = point(event.x, event.y);
			this.send({ op: "move", x: p.x, y: p.y });
		} else if (event.type === "mouse_click") {
			const p = point(event.x, event.y);
			this.send({ op: "click", x: p.x, y: p.y, right: event.button === "right", count: event.count });
		} else if (event.type === "wheel") {
			this.send({ op: "wheel", delta: event.delta });
		} else if (event.type === "key") {
			const vk = KEY_CODES[event.key];
			if (!vk) throw new Error("不支持的按键。");
			this.send({ op: "key", vk });
		} else if (event.type === "text") {
			this.send({ op: "text", text: event.text });
		}
	}

	dispose(): void {
		const child = this.helper;
		this.helper = undefined;
		if (!child) return;
		try { child.stdin.end(); } catch { /* ignore */ }
		try { child.kill(); } catch { /* ignore */ }
	}
}
