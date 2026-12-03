import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import electron from "electron";
import { root } from "./runtime.mjs";

const output = join(root, "out");
assert.ok(existsSync(join(output, "renderer/index.html")), "请先构建桌面版（npm run build）");
const host = join(output, "test-support/design-preview-test.cjs");
await build({
	absWorkingDir: root, entryPoints: ["scripts/lib/design-preview-test-host.ts"], outfile: host, bundle: true,
	platform: "node", format: "cjs", target: "node22", packages: "external", alias: { "@shared": "./src/shared" },
	define: { "import.meta.dirname": "__dirname", "import.meta.url": "__floworkMetaUrl" },
	banner: { js: "const __floworkMetaUrl = require('node:url').pathToFileURL(__filename).href;" },
	logLevel: "warning",
});
const work = mkdtempSync(join(tmpdir(), "flowork-design-live-"));
try {
	for (const folder of ["home", "data", "agent", "project"]) mkdirSync(join(work, folder));
	const env = {
		...process.env, HOME: join(work, "home"), USERPROFILE: join(work, "home"), FLOWORK_DATA_DIR: join(work, "data"),
		FLOWORK_PI_AGENT_DIR: join(work, "agent"), PI_SKIP_VERSION_CHECK: "1", FLOWORK_DESIGN_TEST_DIR: work, FLOWORK_DESIGN_TEST_OUT: output,
	};
	delete env.ELECTRON_RUN_AS_NODE;
	delete env.ELECTRON_RENDERER_URL;
	const result = spawnSync(electron, [host], { env, cwd: root, encoding: "utf8", timeout: 85_000 });
	assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
	process.stdout.write(result.stdout);
} finally { rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
