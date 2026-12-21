import { useEffect, useState } from "react";
import { BROWSER_USE_VERSION, type BrowserUseAction, type BrowserUseStatus } from "@shared/browser-use";
import { api, errorText } from "../../api/client";
import { askConfirm } from "../ConfirmDialog";
import { Button } from "../ui";

const busyLabel: Record<BrowserUseAction, string> = {
	check: "正在检查本机环境…",
	diagnose: "正在测试 Chrome 无头启动…",
	"install-cli": "正在安装 agent-browser，请稍候…",
	"install-chrome": "正在下载 Chrome for Testing，可能需要几分钟…",
};

export function BrowserUseTab() {
	const [status, setStatus] = useState<BrowserUseStatus>();
	const [busy, setBusy] = useState<BrowserUseAction | null>("check");
	const [error, setError] = useState("");

	async function run(action: BrowserUseAction) {
		if (action === "install-cli" && !(await askConfirm({
			title: "安装浏览器运行时？",
			message: `将通过本机 npm 安装 agent-browser@${BROWSER_USE_VERSION} 到 FloWork 专用目录。不会替换系统全局版本，也不会自动下载 Chrome。`,
			confirmLabel: "安装运行时",
		}))) return;
		if (action === "install-chrome" && !(await askConfirm({
			title: "下载 Chrome for Testing？",
			message: "由 agent-browser 下载独立测试浏览器，可能占用数百 MB。已有可用 Chrome 时无需下载。",
			confirmLabel: "下载浏览器",
		}))) return;
		setBusy(action);
		setError("");
		try { setStatus(await api.browserUse(action)); }
		catch (cause) { setError(errorText(cause)); }
		finally { setBusy(null); }
	}

	useEffect(() => { void run("check"); }, []);
	const compatible = status?.version === BROWSER_USE_VERSION;
	const ready = status?.phase === "ready" || status?.phase === "available";
	return (
		<div className="space-y-5">
			<section className="fw-card space-y-4 p-5">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<h3 className="text-sm font-semibold">浏览器运行环境</h3>
					<Button size="sm" disabled={!!busy} onClick={() => void run("check")}>重新检测</Button>
				</div>
				<p role="status" className={busy ? "text-muted" : error || status?.phase === "error" ? "text-err" : ready ? "text-ok" : "text-muted"}>
					{busy ? busyLabel[busy] : error || status?.message}
				</p>
				<div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
					<div><div>agent-browser · {status?.version ?? "未检测到"}</div><div className="mt-1 text-xs text-muted">固定版本 {BROWSER_USE_VERSION}，安装需要 Node.js 和 npm。</div></div>
					<Button size="sm" variant={compatible ? "default" : "primary"} disabled={!!busy} onClick={() => void run("install-cli")}>{compatible ? "重新安装" : "安装运行时"}</Button>
				</div>
				<div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
					<div><div>Chrome</div><div className="mt-1 text-xs text-muted">优先使用已安装的 Chrome，诊断不会打开你的个人资料。</div></div>
					<div className="flex gap-2">
						<Button size="sm" disabled={!!busy || !compatible} onClick={() => void run("diagnose")}>启动诊断</Button>
						{!ready && <Button size="sm" disabled={!!busy || !compatible} onClick={() => void run("install-chrome")}>下载测试浏览器</Button>}
					</div>
				</div>
				{status?.prefix && <p className="text-xs break-all text-muted">托管目录：{status.prefix}</p>}
			</section>
			<section className="fw-card space-y-3 p-5 text-[13px] leading-6 text-muted">
				<h3 className="text-sm font-semibold text-fg">在本地会话中使用</h3>
				<p>切换到执行模式，输入 <code>/skill:browser-use</code> 并描述任务。需要观察或手动登录时，告诉 AI 使用可见窗口。</p>
				<blockquote className="rounded-lg bg-panel-2 px-4 py-3 text-fg">打开我的本地页面，用桌面和手机宽度分别截图，检查导航栏有没有遮挡正文。</blockquote>
				<p>每个会话使用独立的浏览器，不会接管右侧「内置浏览器」的标签或登录状态。多个账号可指定不同代号；明确要求保存后才能跨会话恢复登录。</p>
				<p>操作通过 Shell 执行，遵循当前工具审批设置。请勿在聊天里提供密码、验证码或 Cookie。</p>
			</section>
		</div>
	);
}
