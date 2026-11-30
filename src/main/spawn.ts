import { join } from "node:path";
import { utilityProcess } from "electron";
import type { MainToWorker, WorkerToMain } from "@shared/protocol";
import type { WorkerSpawner } from "../core/worker-process";

const WORKER_PATH = join(import.meta.dirname, "pi-worker.js");

/** 以 Electron 自带的 Node 启动 Worker；隔离桌面入口可指定其构建产物路径。 */
export const createUtilitySpawner = (entry: string): WorkerSpawner => ({ serviceName, env }) => {
	const proc = utilityProcess.fork(entry, [], { serviceName, stdio: "pipe", env });
	return {
		postMessage: (message: MainToWorker) => proc.postMessage(message),
		onMessage: (listener) => void proc.on("message", (message: WorkerToMain) => listener(message)),
		onSpawn: (listener) => void proc.once("spawn", listener),
		onExit: (listener) => void proc.on("exit", listener),
		kill: () => void proc.kill(),
		stdout: proc.stdout,
		stderr: proc.stderr,
	};
};

/** 正常桌面启动固定使用应用安装包内置的 pi worker。 */
export const spawnUtilityWorker = createUtilitySpawner(WORKER_PATH);
