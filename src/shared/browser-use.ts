/** 独立于 WebContentsView 的 Agent 浏览器；不向 renderer 暴露通用进程执行接口。 */
export const BROWSER_USE_VERSION = "0.34.0";
export type BrowserUseAction = "check" | "diagnose" | "install-cli" | "install-chrome";
export interface BrowserUseStatus {
	prefix: string;
	version?: string;
	phase: "missing" | "incompatible" | "needs-chrome" | "available" | "ready" | "error";
	message: string;
}
export interface BrowserUseMethods {
	"browserUse.runtime": { params: { action: BrowserUseAction }; result: BrowserUseStatus };
}
