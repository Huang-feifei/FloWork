/** 定时与批量任务：真实后端 + worker + 模拟模型；审批请求必须阻止自动执行。 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, startIsolatedBackend } from "./lib/isolated-backend.mjs";
import { startMockOpenAI } from "./lib/mock-openai.mjs";

const mock = await startMockOpenAI([
	{ text: "定时任务完成" },
	{ text: "项目A完成" },
	{ text: "项目B完成" },
	{ toolCalls: [{ name: "write", arguments: { path: "blocked.txt", content: "should not write" } }] },
	{ text: "不应到达" },
]);
let backend, client;
try {
	backend = await startIsolatedBackend({ label: "automation" });
	const projectA = join(backend.root, "project-a");
	const projectB = join(backend.root, "project-b");
	mkdirSync(projectA); mkdirSync(projectB);
	const agent = process.env.FLOWORK_PI_AGENT_DIR;
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { mock: {
		baseUrl: mock.url, api: "openai-completions", apiKey: "offline-mock-only",
		models: [{ id: "mock-1", contextWindow: 32000, maxTokens: 2000 }],
	} } }));
	writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-1", packages: [], skills: [], prompts: [], extensions: [] }));
	client = await connect(await backend.waitReady());
	const added = await client.call("projects.add", { paths: [projectA, projectB] });
	const idA = added.added.find(item => item.path === projectA).id;
	const idB = added.added.find(item => item.path === projectB).id;
	const call = (method, params) => client.call(method, params);
	const waitRun = async (kind, status = run => run.status !== "running" && run.status !== undefined) => {
		for (let i = 0; i < 240; i++) {
			const state = await call("automation.state");
			const run = kind === "schedule" ? state.scheduleRuns[0] : state.batchRuns[0];
			if (run && status(run)) return run;
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		throw new Error("等待自动化执行超时");
	};
	let state = await call("automation.state");
	assert.deepEqual(state, { schedules: [], scheduleRuns: [], batches: [], batchRuns: [] });
	await assert.rejects(call("automation.saveSchedule", { input: { name: "坏任务", projectId: idA, prompt: "x", schedule: { type: "once", at: Date.now() - 1000 }, continueSession: false, enabled: true } }), /晚于当前时间/);
	await assert.rejects(call("automation.saveSchedule", { input: { name: "坏Cron", projectId: idA, prompt: "x", schedule: { type: "cron", expression: "bad" }, continueSession: false, enabled: true } }), /Cron/);
	await assert.rejects(call("automation.saveSchedule", { input: { name: "", projectId: idA, prompt: "x", schedule: { type: "interval", minutes: 5 }, continueSession: false, enabled: true } }), /名称/);
	state = await call("automation.saveSchedule", { input: { name: "每日检查", projectId: idA, prompt: "检查当前项目", schedule: { type: "daily", time: "09:00" }, continueSession: false, enabled: true } });
	const schedule = state.schedules[0];
	assert.ok(schedule.nextRunAt > Date.now());
	state = await call("automation.runSchedule", { id: schedule.id });
	assert.equal(state.scheduleRuns[0].status, "running");
	const scheduledRun = await waitRun("schedule");
	assert.equal(scheduledRun.status, "ok");
	assert.equal(scheduledRun.output, "定时任务完成");
	assert.match(JSON.stringify(mock.requests[0].messages), /检查当前项目/);

	state = await call("automation.saveBatch", { input: { name: "批量巡检", prompt: "巡检依赖", projectIds: [idA, idB], concurrency: 1, timeoutMinutes: 5 } });
	const batch = state.batches[0];
	state = await call("automation.startBatch", { id: batch.id });
	assert.equal(state.batchRuns[0].status, "running");
	const batchRun = await waitRun("batch", run => run.status !== "running");
	assert.equal(batchRun.status, "done");
	assert.deepEqual(batchRun.items.map(item => [item.status, item.output]), [["ok", "项目A完成"], ["ok", "项目B完成"]]);

	state = await call("automation.saveSchedule", { input: { name: "需要审批", projectId: idA, prompt: "请写入文件", schedule: { type: "interval", minutes: 60 }, continueSession: false, enabled: false } });
	const blocked = state.schedules.find(item => item.name === "需要审批");
	await call("automation.runSchedule", { id: blocked.id });
	const blockedRun = await waitRun("schedule");
	assert.equal(blockedRun.status, "blocked");
	assert.match(blockedRun.error, /人工确认/);
	assert.equal(existsSync(join(projectA, "blocked.txt")), false);
	state = await call("automation.clearRuns", { kind: "schedule" });
	assert.equal(state.scheduleRuns.length, 0);
	await call("automation.removeSchedule", { id: schedule.id });
	await call("automation.removeBatch", { id: batch.id });
	console.log("✓ 自动化：校验、定时立即运行、批量并发项目隔离、审批阻止写入、历史清理与任务删除");
} finally {
	await client?.close().catch(() => undefined);
	await backend?.stop();
	await mock.close();
}
