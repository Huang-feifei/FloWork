/** 离线回归：深色工作台仅迁移一次，之后尊重用户选择；不读写真实偏好。 */
import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({
	entryPoints: ["src/renderer/src/theme.ts"], bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent",
});
const theme = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`);
const saved = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const values = new Map();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
	getItem: key => values.get(key) ?? null,
	setItem: (key, value) => values.set(key, value),
} });
try {
	assert.equal(theme.storedTheme(), "dark");
	assert.equal(values.get("flowork.theme"), "dark");
	for (const mode of ["light", "system", "dark"]) {
		theme.storeTheme(mode);
		assert.equal(theme.storedTheme(), mode, "迁移后不能覆盖用户的新选择");
	}
	values.clear();
	values.set("flowork.theme", "light");
	assert.equal(theme.storedTheme(), "dark", "旧版工作台只迁移一次到深色");
	theme.storeTheme("light");
	assert.equal(theme.storedTheme(), "light");
	values.set("flowork.theme", "invalid");
	assert.equal(theme.storedTheme(), "dark");
	Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("storage blocked"); } });
	assert.equal(theme.storedTheme(), "dark");
	assert.doesNotThrow(() => theme.storeTheme("system"));
	console.log("✓ 深色默认、一次性迁移、后续用户选择与存储异常降级通过");
} finally {
	if (saved) Object.defineProperty(globalThis, "localStorage", saved);
	else delete globalThis.localStorage;
}
