/** Run with node --test scripts/test-port-forward.mjs. No socket, SSH subprocess or database is used. */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const bundle = await build({ entryPoints: [join(root, "src/core/port-forward.ts")], bundle: true, platform: "node", format: "esm", write: false, tsconfig: join(root, "tsconfig.node.json") });
const { PortForwardManager, createOpenSshForwardTransport, normalizePortForward } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].contents).toString("base64")}`);

const host = { id: "fake", createdAt: 0, name: "Test host", host: "ssh-alias", user: "ops", port: 2222, auth: "key", keyPath: "fake ssh key" };
const local = { kind: "local", hostId: host.id, name: "App", listenPort: 8030, destinationHost: "app.internal", destinationPort: 3000 };
const dynamic = { kind: "dynamic", hostId: host.id, name: "Proxy", listenPort: 9030 };

function fakeConnection() {
	const startup = Promise.withResolvers();
	const shutdown = Promise.withResolvers();
	const connection = {
		ready: startup.promise,
		closed: shutdown.promise,
		closeCalls: 0,
		close() { connection.closeCalls++; startup.reject(new Error("cancelled")); shutdown.resolve(); },
		markReady() { startup.resolve(); },
		fail(error) { startup.reject(error); shutdown.resolve(error); },
		disconnect() { shutdown.resolve(new Error("disconnected")); },
	};
	return connection;
}

async function scenario(t, transport) {
	const dir = await mkdtemp(join(tmpdir(), "flowork-forward-"));
	const file = join(dir, "definitions.json");
	const hosts = new Map([[host.id, host], ["other", { ...host, id: "other" }]]);
	const connections = [];
	const next = [];
	const store = { async get(id) { return hosts.get(id); }, async require(id) { assert.ok(hosts.has(id), "host no longer available"); return hosts.get(id); } };
	const manager = new PortForwardManager(store, { file, transport: transport ?? ((h, definition) => {
		assert.equal(h.id, definition.hostId);
		const connection = fakeConnection();
		connections.push(connection);
		next.shift()?.(connection);
		return connection;
	}) });
	t.after(async () => { await manager.dispose(); await rm(dir, { recursive: true, force: true }); });
	return { manager, store, file, hosts, connections, nextConnection: () => new Promise(resolve => next.push(resolve)) };
}

async function startPending({ manager, nextConnection }, id) {
	const spawned = nextConnection();
	const started = manager.start(id);
	void started.catch(() => undefined);
	return { connection: await spawned, started };
}

test("validates ports and DNS/IP literals, rejects arbitrary kinds and unsafe endpoint syntax", () => {
	for (const value of [0, 65536, 2.5, "80", NaN, Infinity]) {
		assert.throws(() => normalizePortForward({ ...local, listenPort: value }));
		assert.throws(() => normalizePortForward({ ...local, destinationPort: value }));
	}
	for (const value of ["foo:8080", "https://app.internal", "app/internal", "[localhost]", "[::1", "fe80::1%eth0", "foo bar", "foo\n", "*", "-test", "a..b", "169.254.290.1", "name@host", "127.0.0.1,ignored.host"]) {
		assert.throws(() => normalizePortForward({ ...local, destinationHost: value }), value);
	}
	assert.equal(normalizePortForward({ ...local, destinationHost: " [2001:db8::1] " }).destinationHost, "2001:db8::1");
	assert.equal(normalizePortForward({ ...local, destinationHost: "127.0.0.1" }).destinationHost, "127.0.0.1");
	assert.equal(normalizePortForward({ ...local, destinationHost: "app.example." }).destinationHost, "app.example.");
	assert.throws(() => normalizePortForward({ ...local, kind: "remote" }));
	assert.throws(() => normalizePortForward({ ...dynamic, destinationPort: 80 }));
	assert.throws(() => normalizePortForward({ ...dynamic, bindHost: "0.0.0.0" }));
	assert.throws(() => normalizePortForward({ ...local, password: "not a field" }));
});

test("persists definitions only; neither create nor subsequent manager instances auto-start", async t => {
	const s = await scenario(t);
	await assert.rejects(s.manager.create({ ...local, hostId: "missing" }), /主机不存在/);
	const created = await s.manager.create({ ...local, name: "  My App  " });
	assert.equal(created.name, "My App");
	assert.equal(created.status, "stopped");
	assert.equal(s.connections.length, 0);
	const { connection, started } = await startPending(s, created.id);
	connection.markReady();
	assert.equal((await started).status, "running");
	const { status: _, ...definition } = created;
	assert.deepEqual(JSON.parse(await readFile(s.file, "utf8")), { version: 1, definitions: [definition] });
	await s.manager.dispose();
	assert.equal(connection.closeCalls, 1);
	await assert.rejects(s.manager.start(created.id), /服务已关闭/);
	const restored = new PortForwardManager(s.store, { file: s.file, transport() { assert.fail("loaded definitions must not start"); } });
	assert.deepEqual(await restored.list(), [created]);
	await restored.dispose();
});

test("explicit lifecycle: one process per listener, startup failure and disconnect are distinct, restart is manual", async t => {
	const s = await scenario(t);
	const first = await s.manager.create(local);
	const samePort = await s.manager.create({ ...dynamic, listenPort: first.listenPort });
	const attempt = await startPending(s, first.id);
	assert.equal((await s.manager.list())[0].status, "starting");
	assert.equal((await s.manager.start(first.id)).status, "starting");
	await assert.rejects(s.manager.start(samePort.id), /另一条转发/);
	assert.equal(s.connections.length, 1);
	attempt.connection.fail(new Error("address unavailable"));
	await assert.rejects(attempt.started, /address unavailable/);
	assert.equal((await s.manager.list())[0].status, "failed");
	const retry = await startPending(s, first.id);
	retry.connection.markReady();
	assert.equal((await retry.started).status, "running");
	retry.connection.disconnect();
	assert.equal((await s.manager.list())[0].status, "disconnected");
	assert.equal(s.connections.length, 2);
	assert.equal((await s.manager.stop(first.id)).status, "stopped");
	const otherAttempt = await startPending(s, samePort.id);
	assert.equal((await s.manager.stop(samePort.id)).status, "stopped");
	assert.equal((await otherAttempt.started).status, "stopped");
	assert.equal(otherAttempt.connection.closeCalls, 1);
});

test("removing a definition or host stops its children, without touching another host", async t => {
	const s = await scenario(t);
	const first = await s.manager.create(local);
	const second = await s.manager.create(dynamic);
	const unaffected = await s.manager.create({ ...local, hostId: "other", listenPort: 8031 });
	const attempt1 = await startPending(s, first.id);
	attempt1.connection.markReady();
	await attempt1.started;
	const attempt2 = await startPending(s, second.id);
	const attempt3 = await startPending(s, unaffected.id);
	attempt3.connection.markReady();
	await attempt3.started;
	assert.equal(await s.manager.remove(first.id), null);
	assert.equal(attempt1.connection.closeCalls, 1);
	s.hosts.delete(host.id);
	await s.manager.removeHost(host.id);
	await attempt2.started;
	assert.equal(attempt2.connection.closeCalls, 1);
	assert.equal(attempt3.connection.closeCalls, 0);
	assert.deepEqual((await s.manager.list()).map(item => [item.id, item.status]), [[unaffected.id, "running"]]);
});

test("stop remains available when the persisted definitions become unreadable", async t => {
	const s = await scenario(t);
	const first = await s.manager.create(local);
	const { connection, started } = await startPending(s, first.id);
	connection.markReady();
	await started;
	await writeFile(s.file, "{");
	await assert.rejects(s.manager.list(), /无法读取/);
	assert.equal((await s.manager.stop(first.id)).status, "stopped");
	assert.equal(connection.closeCalls, 1);
	assert.equal(await readFile(s.file, "utf8"), "{");
});

function fakeOpenSsh(timeoutMs) {
	const calls = [];
	const transport = createOpenSshForwardTransport((command, args, options) => {
		const child = Object.assign(new EventEmitter(), {
			pid: 1, stdout: new PassThrough(), stderr: new PassThrough(), signals: [],
			finish(code, signal) { child.emit("close", code, signal); },
			kill(signal = "SIGTERM") {
				child.signals.push(signal);
				queueMicrotask(() => child.finish(null, signal));
				return true;
			},
		});
		calls.push({ command, args, options, child });
		return child;
	}, timeoutMs);
	return { calls, transport };
}

// Only the binary lookup reads the filesystem. The fake replaces spawn for BOTH -G and live argv.
const previousSsh = process.env.FLOWORK_SSH;
const previousConfig = process.env.FLOWORK_SSH_CONFIG;
process.env.FLOWORK_SSH = process.execPath;
process.env.FLOWORK_SSH_CONFIG = "fake config path";
process.on("exit", () => {
	if (previousSsh === undefined) delete process.env.FLOWORK_SSH; else process.env.FLOWORK_SSH = previousSsh;
	if (previousConfig === undefined) delete process.env.FLOWORK_SSH_CONFIG; else process.env.FLOWORK_SSH_CONFIG = previousConfig;
});

const definition = input => ({ ...input, id: "fake-definition", createdAt: 0 });
const printConfig = (child, ...lines) => { child.stdout.write(`${lines.join("\r\n")}\r\n`); child.finish(0); };
const settings = [
	"host ssh-alias", "hostname resolved.internal", "user ops", "port 2222", "stricthostkeychecking accept-new",
	"batchmode yes", "identitiesonly yes", "identityfile C:\\Work Dir\\key", "identityagent $SSH_AUTH_SOCK", "certificatefile ~/key-cert.pub",
	"hostkeyalias pinned-name", "userknownhostsfile ~/.ssh/pinned", "globalknownhostsfile /default/keys /default/keys2",
	"securitykeyprovider internal", "checkhostip no",
];
const appForward = "localforward [127.0.0.1]:8030 [app.internal]:3000";
const markerOf = ({ args }) => args.find(arg => arg.startsWith("LocalCommand=echo ")).split(" ")[1];
function verifyConfig(calls, app = appForward, config = settings) {
	printConfig(calls[1].child, ...config, "permitlocalcommand yes", `localcommand echo ${markerOf(calls[1])}`, "exitonforwardfailure yes", app);
}
function launchLocal(calls) {
	printConfig(calls[0].child, ...settings);
	verifyConfig(calls);
	assert.equal(calls.length, 3);
	return calls[2];
}

test("live SSH freezes the resolved alias, auth and host keys; user forwards and session settings stay offline", async () => {
	for (const [input, flag, spec, expected] of [
		[{ ...local, destinationHost: "::1" }, "-L", "127.0.0.1:8030:[::1]:3000", "localforward [127.0.0.1]:8030 [::1]:3000"],
		[dynamic, "-D", "127.0.0.1:9030", "dynamicforward [127.0.0.1]:9030"],
	]) {
		const { calls, transport } = fakeOpenSsh();
		const forward = transport(host, definition(input));
		assert.equal(calls[0].args[0], "-G");
		assert.equal(calls[0].args[calls[0].args.indexOf("-F") + 1], "fake config path");
		assert.ok(calls[0].args.includes('identityfile="fake ssh key"'));
		printConfig(calls[0].child, ...settings,
			"remoteforward [*]:3000 [127.0.0.1]:8030", "localforward [0.0.0.0]:9999 [/path]:0", "dynamicforward [*]:9000",
			"clearallforwardings yes", "localcommand echo USER_COMMAND", "remotecommand user command", "controlmaster auto",
			"controlpath /shared/socket", "controlpersist 600", "forkafterauthentication yes", "sessiontype subsystem", "requesttty force",
			"forwardagent yes", "forwardx11 yes", "sendenv USER_VALUE", "setenv OTHER=value", "channeltimeout global=30s");
		assert.equal(calls.length, 2);
		assert.equal(calls[1].args[0], "-G");
		verifyConfig(calls, expected);
		const { args, options, child } = calls[2];
		assert.deepEqual(args, calls[1].args.slice(1));
		assert.deepEqual(args.slice(-4), [flag, spec, "--", "ssh-alias"]);
		for (const [option, value] of [["-F", devNull], ["-p", "2222"], ["-l", "ops"]]) assert.equal(args[args.indexOf(option) + 1], value);
		for (const value of ['hostname="resolved.internal"', 'identityfile="C:\\\\Work Dir\\\\key"', 'identityagent="$SSH_AUTH_SOCK"',
			'certificatefile="~/key-cert.pub"', 'hostkeyalias="pinned-name"', 'userknownhostsfile="~/.ssh/pinned"', "-N", "-T",
			"StrictHostKeyChecking=accept-new", "BatchMode=yes", "ExitOnForwardFailure=yes", "ControlPath=none", "ForwardAgent=no", "ForwardX11=no"]) assert.ok(args.includes(value), value);
		for (const forbidden of ["-R", "-f", "fake config path", "USER_COMMAND", "/shared/socket", "USER_VALUE", flag === "-L" ? "-D" : "-L"]) assert.ok(!args.some(arg => arg.includes(forbidden)), forbidden);
		assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
		const marker = markerOf(calls[2]);
		let isReady = false;
		void forward.ready.then(() => { isReady = true; });
		child.stderr.write(`${marker}\n`); // A server banner or diagnostic is not readiness.
		child.stdout.write(`not a ${marker}`);
		child.stdout.write("\r\n"); // Don't accept the suffix of an overlong line, even split at CRLF.
		await Promise.resolve();
		assert.equal(isReady, false);
		child.stdout.write(marker.slice(0, 5));
		child.stdout.write(`${marker.slice(5)}\r\n`);
		await forward.ready;
		assert.equal(isReady, true);
		forward.close();
		await forward.closed;
		assert.deepEqual(child.signals, ["SIGTERM"]);
	}
});

test("an unexpected isolated listener, missing local command or changed connection policy prevents live SSH", async () => {
	for (const [forwardSpec, config, expected] of [
		["localforward [0.0.0.0]:8030 [app.internal]:3000", settings, /受控监听/],
		[`${appForward}\r\nremoteforward [*]:3000 [127.0.0.1]:8030`, settings, /受控监听/],
		[appForward, settings.filter(line => !line.startsWith("identityfile ")), /identityfile/],
		[appForward, [...settings, "gssapiauthentication yes"], /无法安全保留/],
		[appForward, settings.map(line => line.startsWith("globalknownhostsfile ") ? "globalknownhostsfile /other/keys /other/keys2" : line), /globalknownhostsfile/],
	]) {
		const { calls, transport } = fakeOpenSsh();
		const forward = transport(host, definition(local));
		printConfig(calls[0].child, ...settings);
		verifyConfig(calls, forwardSpec, config);
		await assert.rejects(forward.ready, expected);
		await forward.closed;
		assert.equal(calls.length, 2);
	}
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	printConfig(calls[0].child, ...settings);
	printConfig(calls[1].child, ...settings, appForward, "exitonforwardfailure yes");
	await assert.rejects(forward.ready, /OpenSSH/);
	await forward.closed;
	assert.equal(calls.length, 2);
});

test("proxy and external auth/host-key helpers are explicitly rejected, before preparing password auth", async () => {
	const passwordHost = { ...host, auth: "password", password: "fake test credential" };
	for (const target of [host, passwordHost]) for (const config of ["proxyjump jump.internal", "proxycommand arbitrary local command", "knownhostscommand arbitrary local command", "pkcs11provider /extra/module", "securitykeyprovider /extra/module"]) {
		const { calls, transport } = fakeOpenSsh();
		const forward = transport(target, definition(local));
		assert.equal(calls[0].options.env.FLOWORK_SSH_SECRET, undefined);
		assert.equal(calls[0].options.env.SSH_ASKPASS_REQUIRE, "never");
		printConfig(calls[0].child, ...settings, config);
		await assert.rejects(forward.ready, new RegExp(config.split(" ")[0]));
		assert.doesNotMatch((await forward.closed).message, /arbitrary local command|fake test credential/);
		assert.equal(calls.length, 1);
	}
});

test("only a verified direct SSH child gets its saved password; OpenSSH 8.1 receives a clear upgrade hint", async t => {
	const dir = await mkdtemp(join(tmpdir(), "flowork-forward-askpass-test-"));
	const envChanges = { TMP: dir, TEMP: dir, TMPDIR: dir, flowork_ssh_secret: "inherited fixture", SSH_ASKPASS: "fake inherited helper" };
	const before = Object.fromEntries(Object.keys(envChanges).map(key => [key, process.env[key]]));
	Object.assign(process.env, envChanges);
	t.after(async () => {
		for (const [key, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		await rm(dir, { recursive: true, force: true });
	});
	const passwordHost = { ...host, auth: "password", password: "fake test credential" };
	const passwordSettings = settings.filter(line => !line.startsWith("batchmode ")).concat("batchmode no", "preferredauthentications password,keyboard-interactive", "numberofpasswordprompts 1");
	for (const [version, supported] of [["OpenSSH_for_Windows_8.1p1", false], ["OpenSSH_for_Windows_9.5p1", true]]) {
		const { calls, transport } = fakeOpenSsh();
		const forward = transport(passwordHost, definition(local));
		calls[0].child.stderr.write(`${version}, test\r\n`);
		printConfig(calls[0].child, ...passwordSettings);
		for (const { options } of calls) {
			assert.ok(!Object.keys(options.env).some(key => /^(flowork_ssh_secret|ssh_askpass)$/i.test(key)));
			assert.equal(options.env.SSH_ASKPASS_REQUIRE, "never");
		}
		if (!supported) {
			await assert.rejects(forward.ready, /OpenSSH 8\.4/);
			await forward.closed;
			assert.equal(calls.length, 1);
			continue;
		}
		verifyConfig(calls, appForward, passwordSettings);
		assert.equal(calls.length, 3);
		const call = calls[2];
		assert.equal(call.options.env.FLOWORK_SSH_SECRET, passwordHost.password);
		assert.equal(call.options.env.SSH_ASKPASS_REQUIRE, "force");
		assert.ok(call.args.includes("ProxyCommand=none"));
		assert.ok(call.args.includes("PreferredAuthentications=password,keyboard-interactive"));
		assert.ok(!call.args.some(arg => arg.includes(passwordHost.password)));
		call.child.stdout.write(`${markerOf(call)}\n`);
		await forward.ready;
		forward.close();
		await forward.closed;
	}
});

test("noninteractive host-key checking does not trust an unrecorded key", async () => {
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	const policy = value => settings.map(line => line.startsWith("stricthostkeychecking ") ? `stricthostkeychecking ${value}` : line);
	printConfig(calls[0].child, ...policy("ask"));
	verifyConfig(calls, appForward, policy("true"));
	assert.ok(calls[2].args.includes("StrictHostKeyChecking=yes"));
	calls[2].child.stderr.write("No ED25519 host key is known for hidden-alias and you have requested strict checking.\r\nHost key verification failed.\r\n");
	calls[2].child.finish(255);
	await assert.rejects(forward.ready, /核对指纹/);
	assert.doesNotMatch((await forward.closed).message, /hidden-alias|FLOWORK_HOST_KEY_CHANGED/);

	const insecure = fakeOpenSsh();
	const rejected = insecure.transport(host, definition(local));
	printConfig(insecure.calls[0].child, ...policy("false"));
	await assert.rejects(rejected.ready, /stricthostkeychecking/);
	await rejected.closed;
	assert.equal(insecure.calls.length, 1);
});

test("stopping during isolated validation never spawns live SSH", async () => {
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	printConfig(calls[0].child, ...settings);
	forward.close();
	verifyConfig(calls);
	await assert.rejects(forward.ready, /取消/);
	await forward.closed;
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1].child.signals, ["SIGTERM"]);
});

test("preflight timeout terminates the child and never starts the connection", async () => {
	const { calls, transport } = fakeOpenSsh(20);
	const forward = transport(host, definition(local));
	await assert.rejects(forward.ready, /超时/);
	await forward.closed;
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].child.signals, ["SIGTERM"]);
});

test("an exited SSH is reclaimed even if a local helper leaves stderr open", async () => {
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	const call = launchLocal(calls);
	call.child.stdout.write(`${markerOf(call)}\n`);
	await forward.ready;
	call.child.emit("exit", 255, null);
	assert.match((await forward.closed).message, /连接已断开/);
	assert.equal(call.child.stderr.destroyed, true);
});

test("an occupied listener or already-exited SSH cannot confirm readiness", async () => {
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	const call = launchLocal(calls);
	call.child.stderr.write("bind [127.0.0.1]:8030: Address already in use\n");
	call.child.emit("exit", 255, null);
	call.child.stdout.write(`${markerOf(call)}\n`);
	call.child.finish(255);
	await assert.rejects(forward.ready, /本地端口已被占用/);
	await forward.closed;
});

test("host key rejection carries the existing prefix but not raw diagnostics", async () => {
	const { calls, transport } = fakeOpenSsh();
	const forward = transport(host, definition(local));
	const { child } = launchLocal(calls);
	child.stderr.write("REMOTE HOST IDENTIFICATION HAS CHANGED\nOffending: NEVER_EXPOSE_THIS\n");
	child.finish(255);
	await assert.rejects(forward.ready, { message: /^FLOWORK_HOST_KEY_CHANGED:fake\n/ });
	assert.doesNotMatch((await forward.closed).message, /NEVER_EXPOSE_THIS/);
});
