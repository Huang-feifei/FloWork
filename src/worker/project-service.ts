import { randomUUID } from "node:crypto";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { MainToWorker, WorkerToMain, WorkMode } from "@shared/protocol";
import { Type } from "typebox";
import { MAX_PROJECT_SERVICE_COMMAND, PROJECT_SERVICE_SHELL, START_PROJECT_SERVICE, validateProjectServiceCommand } from "./project-service-command";

// 主进程分别限制审批和启动等待；这里另设兜底，防止 IPC 响应丢失时一直占用工具。
const RESPONSE_TIMEOUT_MS = 5 * 60_000;

type ResultMessage = Extract<MainToWorker, { kind: "start_project_service_result" }>;

type Pending = (message: ResultMessage, cancelMain?: boolean) => void;

export class ProjectServiceBridge {
	private readonly pending = new Map<string, Pending>();

	constructor(private readonly send: (message: WorkerToMain) => void) {}

	start(command: string, signal?: AbortSignal): Promise<{ id: string }> {
		if (signal?.aborted) return Promise.reject(new Error("运行已中断，未请求启动项目服务"));
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const finish: Pending = (message, cancelMain) => {
				if (!this.pending.delete(id)) return;
				clearTimeout(timer);
				signal?.removeEventListener("abort", abort);
				if (message.ok) resolve(message.result);
				else reject(new Error(message.error));
				if (cancelMain) {
					try { this.send({ kind: "cancel_start_project_service", id }); }
					catch { /* IPC 已关闭；主进程会在退出或超时时清理。 */ }
				}
			};
			const cancel = (error: string) => finish({ kind: "start_project_service_result", id, ok: false, error }, true);
			const abort = () => cancel("项目服务启动请求已取消；若已批准，请检查服务状态，不会自动重试");
			const timer = setTimeout(() => cancel("等待项目服务响应超时，请检查服务状态，不会自动重试"), RESPONSE_TIMEOUT_MS);
			this.pending.set(id, finish);
			signal?.addEventListener("abort", abort, { once: true });
			try { this.send({ kind: "start_project_service", id, command }); }
			catch (error) {
				cancel(`发送项目服务启动请求失败：${error instanceof Error ? error.message : String(error)}；不会自动重试`);
			}
		});
	}

	answer(message: ResultMessage): void {
		this.pending.get(message.id)?.(message);
	}

	cancelAll(): void {
		for (const [id, finish] of this.pending) {
			finish({ kind: "start_project_service_result", id, ok: false, error: "项目服务启动请求已取消；若已批准，请检查服务状态，不会自动重试" }, true);
		}
	}
}

export function createProjectServiceExtension(bridge: ProjectServiceBridge, getMode: () => WorkMode): ExtensionFactory {
	return (pi) => pi.registerTool({
		name: START_PROJECT_SERVICE,
		label: "启动项目服务",
		description: `启动当前本地项目中长期运行、无需交互的前台服务，返回服务 ID。仅本地父会话的执行模式可用，每次都会展示完整命令并等待用户明确批准。使用 ${PROJECT_SERVICE_SHELL} 命令，工作目录由主进程绑定到项目。不接受 daemonize、后台运行或需要输入的命令。`,
		promptSnippet: "经用户逐次确认后启动本地项目的长期前台服务",
		promptGuidelines: ["长期运行的非交互项目服务用 start_project_service，不要用普通 bash 在后台运行。拒绝、取消、超时或失败后，不要自动重试或改用 Shell 绕过审批。"],
		exposure: "model-only",
		executionMode: "sequential",
		parameters: Type.Object({
			command: Type.String({ minLength: 1, maxLength: MAX_PROJECT_SERVICE_COMMAND, description: `在项目根目录用 ${PROJECT_SERVICE_SHELL} 执行的完整非交互前台命令` }),
		}, { additionalProperties: false }),
		async execute(_id, { command }, signal) {
			if (getMode() !== "execute") throw new Error("计划模式禁止启动项目服务");
			validateProjectServiceCommand(command);
			const result = await bridge.start(command, signal);
			return { content: [{ type: "text", text: `项目服务启动请求已完成，服务 ID：${result.id}` }], details: result };
		},
	});
}
