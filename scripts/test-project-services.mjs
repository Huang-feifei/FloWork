// Standalone offline regression: node scripts/test-project-services.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const windows = process.platform === "win32";
const quote = (arg) => windows ? `"${arg}"` : `'${arg.replaceAll("'", `'"'"'`)}'`;
const fixtureName = "service fixture.cjs";
const script = (role) => [process.execPath, fixtureName, role].map(quote).join(" ");

const fixture = `
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const role = process.argv[2];
function mark() {
  fs.writeFileSync(role + '.tmp', JSON.stringify({ pid: process.pid, cwd: process.cwd() }));
  fs.renameSync(role + '.tmp', role + '.json');
}
function child(role) {
  // On Windows the Job must catch a grandchild even if Node gives it a new console group.
  return spawn(process.execPath, [__filename, role], {
    stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' && role === 'leaf',
  });
}
if (role === 'root') {
  child('child');
  process.stdout.write('早'.repeat(75_000) + '\\nSTDOUT-TAIL\\n', () => process.stderr.write('STDERR-TAIL\\n'));
} else if (role === 'child') {
  child('leaf');
} else if (role === 'natural') {
  child('natural-child').unref();
  const poll = setInterval(() => {
    if (fs.existsSync('natural-child.json')) process.exit(7);
  }, 20);
}
mark();
setInterval(() => {}, 1000);
`;

async function eventually(label, check) {
	const deadline = Date.now() + 10_000;
	do {
		const result = await check();
		if (result) return result;
		await delay(30);
	} while (Date.now() < deadline);
	assert.fail(`Timed out: ${label}`);
}

async function alive(pid) {
	try {
		process.kill(pid, 0); // Query only; never terminate via a test fixture's recorded PID.
		// On Linux a dead orphan can be left as a zombie by a container's PID 1.
		if (process.platform === "linux") {
			const stat = await readFile(`/proc/${pid}/stat`, "utf8");
			return !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
		}
		return true;
	} catch (error) {
		if (error.code === "ESRCH" || error.code === "ENOENT") return false;
		throw error;
	}
}

const cwd = await mkdtemp(join(tmpdir(), "flowork-service & (回归)-"));
let manager, unmanaged;
try {
	const bundle = join(cwd, "project-services.mjs");
	await build({
		entryPoints: [fileURLToPath(new URL("../src/core/project-services.ts", import.meta.url))],
		bundle: true, outfile: bundle, platform: "node", format: "esm", target: "node22",
	});
	await writeFile(join(cwd, fixtureName), fixture);
	const { ProjectServiceManager } = await import(pathToFileURL(bundle).href);
	const notifications = [];
	manager = new ProjectServiceManager((projectId) => notifications.push([projectId, ...manager.list(projectId).map((s) => s.status)]));
	const pidOf = (role) => eventually(`${role} is ready`, async () => {
		try {
			const reported = JSON.parse(await readFile(join(cwd, `${role}.json`), "utf8"));
			assert.equal(reported.cwd, cwd);
			return reported.pid;
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	});
	const gone = (pids) => eventually(`processes ${pids.join(", ")} have exited`, async () => !(await Promise.all(pids.map(alive))).some(Boolean));

	await assert.rejects(manager.start("invalid", join(cwd, "missing directory"), script("never"), "user"), /无法启动项目服务/);
	assert.deepEqual(manager.list("invalid"), []);
	console.log("PASS startup failure leaves no service record");

	unmanaged = spawn(process.execPath, [fixtureName, "unmanaged"], { cwd, stdio: "ignore", windowsHide: true });
	await once(unmanaged, "spawn");
	const unmanagedPid = await pidOf("unmanaged");
	assert.equal(unmanagedPid, unmanaged.pid);
	const started = await manager.start("alpha", cwd, script("root"), "agent");
	assert.equal(started.status, "running");
	assert.equal(started.source, "agent");
	assert.equal(started.projectId, "alpha");
	const tree = await Promise.all(["root", "child", "leaf"].map(pidOf));
	assert.ok((await Promise.all([started.pid, ...tree].map(alive))).every(Boolean));
	assert.deepEqual(manager.list("other"), []);
	assert.throws(() => manager.log("other", started.id), /项目服务不存在/);
	await manager.stop("other", started.id);
	assert.ok((await Promise.all(tree.map(alive))).every(Boolean));
	const tail = await eventually("bounded stdout/stderr tail", () => {
		const text = manager.log("alpha", started.id);
		return text.includes("STDERR-TAIL") && text;
	});
	assert.match(tail, /已截断/);
	assert.match(tail, /STDOUT-TAIL/);
	assert.doesNotMatch(tail, /\uFFFD/);
	assert.ok(Buffer.byteLength(tail) <= 64 * 1024 + 80);
	await Promise.all([manager.stop("alpha", started.id), manager.stop("alpha", started.id)]);
	assert.equal(manager.list("alpha")[0]?.status, "exited");
	assert.equal(manager.list("alpha")[0]?.exitCode, null);
	await gone([started.pid, ...tree]);
	assert.equal(await alive(unmanagedPid), true);
	assert.deepEqual(notifications.filter(([projectId]) => projectId === "alpha"), [["alpha", "running"], ["alpha", "stopping"], ["alpha", "exited"]]);
	console.log("PASS bounded logs, scoped/idempotent stop, all descendants gone and unrelated same-name Node alive");

	const natural = await manager.start("natural", cwd, script("natural"), "user");
	const naturalPid = await pidOf("natural-child");
	const exited = await eventually("natural exit", () => manager.list("natural").find((s) => s.id === natural.id && s.status === "exited"));
	assert.equal(exited.exitCode, 7);
	await gone([natural.pid, naturalPid]);
	console.log("PASS natural exit code retained and left-behind descendant cleaned up");

	const removable = await manager.start("remove", cwd, script("remove"), "user");
	const removePid = await pidOf("remove");
	const removal = manager.removeProject("remove");
	await assert.rejects(manager.start("remove", cwd, script("never"), "user"), /正在清理/);
	await removal;
	assert.deepEqual(manager.list("remove"), []);
	await gone([removable.pid, removePid]);
	console.log("PASS project removal cleans up and blocks concurrent admission");

	const closing = await manager.start("shutdown", cwd, script("shutdown"), "user");
	const shutdownPid = await pidOf("shutdown");
	const pending = assert.rejects(manager.start("pending", cwd, script("shutdown-pending"), "user"), /无法启动项目服务/);
	await Promise.all([manager.shutdown(), pending, manager.shutdown()]);
	await gone([closing.pid, shutdownPid]);
	assert.deepEqual(manager.list("shutdown"), []);
	assert.deepEqual(manager.list("pending"), []);
	await assert.rejects(manager.start("shutdown", cwd, script("never"), "user"), /正在清理/);
	assert.equal(await alive(unmanagedPid), true);
	console.log("PASS shutdown handles running and pending starts without affecting the unrelated process");
	console.log(`PROJECT SERVICES REGRESSION OK (${process.platform}, offline)`);
} finally {
	try {
		await manager?.shutdown();
	} finally {
		if (unmanaged?.pid && unmanaged.exitCode === null && unmanaged.signalCode === null) {
			const stopped = once(unmanaged, "exit");
			unmanaged.kill();
			await stopped;
		}
		await rm(cwd, { recursive: true, force: true });
	}
}
