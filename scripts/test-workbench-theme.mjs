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

/** 离线回归：本机会话纹理默认开启，只有显式 false 才关闭；不读写真实偏好。 */
{
	const { outputFiles: appearanceFiles } = await build({
		entryPoints: ["src/renderer/src/appearance.ts"], bundle: true, platform: "node", format: "esm", write: false, logLevel: "silent",
	});
	const appearance = await import(`data:text/javascript;base64,${Buffer.from(appearanceFiles[0].text).toString("base64")}`);
	const savedStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	const savedDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
	const stored = new Map();
	const dataset = {};
	const cssVars = new Map();
	const root = {
		dataset,
		style: {
			setProperty: (key, value) => cssVars.set(key, value),
			removeProperty: key => cssVars.delete(key),
		},
	};
	const hasSessionTexture = () => Object.prototype.hasOwnProperty.call(dataset, "sessionTexture");
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
		getItem: key => stored.get(key) ?? null,
		setItem: (key, value) => stored.set(key, value),
	} });
	Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: root } });
	try {
		const defaults = appearance.DEFAULT_APPEARANCE;
		assert.equal(defaults.sessionTexture, true, "默认开启会话纹理");

		// 旧版本 JSON、缺字段与非法值都回退为开启；只有显式 false 才关闭
		assert.equal(appearance.normalizeAppearance(undefined).sessionTexture, true);
		assert.equal(appearance.normalizeAppearance(null).sessionTexture, true);
		assert.equal(appearance.normalizeAppearance({}).sessionTexture, true);
		assert.equal(appearance.normalizeAppearance({ accent: "purple", font: "cn" }).sessionTexture, true, "旧版外观没有该字段时保持开启");
		for (const bad of ["false", "off", "", 0, 1, [], {}, null]) {
			assert.equal(appearance.normalizeAppearance({ sessionTexture: bad }).sessionTexture, true, `非法值 ${JSON.stringify(bad)} 回退开启`);
		}
		assert.equal(appearance.normalizeAppearance({ sessionTexture: false }).sessionTexture, false, "显式 false 关闭");
		assert.equal(appearance.normalizeAppearance({ sessionTexture: true }).sessionTexture, true);

		// 存储往返：false 能保存并读回，之后可以恢复 true
		appearance.storeAppearance({ ...defaults, sessionTexture: false });
		assert.equal(appearance.storedAppearance().sessionTexture, false, "false 往返");
		assert.equal(JSON.parse(stored.get("flowork.appearance")).sessionTexture, false);
		appearance.storeAppearance({ ...appearance.storedAppearance(), sessionTexture: true });
		assert.equal(appearance.storedAppearance().sessionTexture, true, "恢复 true 往返");
		stored.set("flowork.appearance", JSON.stringify({ accent: "green", scale: "loose" }));
		assert.equal(appearance.storedAppearance().sessionTexture, true, "旧版存储缺字段视为开启");
		stored.set("flowork.appearance", JSON.stringify({ sessionTexture: "off" }));
		assert.equal(appearance.storedAppearance().sessionTexture, true, "存储中的非法值视为开启");

		// <html> 上的钩子：禁用时写 off，启用时删除字段
		appearance.applyAppearance({ ...defaults, sessionTexture: false });
		assert.equal(dataset.sessionTexture, "off", "禁用时写 off");
		appearance.applyAppearance({ ...defaults, sessionTexture: true });
		assert.equal(hasSessionTexture(), false, "启用时删除字段");
		appearance.applyAppearance({ ...defaults, sessionTexture: false });
		assert.equal(dataset.sessionTexture, "off");
		appearance.applyAppearance({ ...defaults });
		assert.equal(hasSessionTexture(), false, "对象缺字段时按开启处理并移除 off");
		assert.equal(dataset.accent, "blue", "其他外观字段仍照常写入");

		// 存储不可用时默认开启，不抛错
		Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("storage blocked"); } });
		assert.equal(appearance.storedAppearance().sessionTexture, true);
		assert.doesNotThrow(() => appearance.storeAppearance({ ...defaults, sessionTexture: false }));

		console.log("✓ 会话纹理默认开启、仅显式 false 关闭、存储往返与 data-sessionTexture 钩子通过");
	} finally {
		if (savedDocument) Object.defineProperty(globalThis, "document", savedDocument);
		else delete globalThis.document;
		if (savedStorage) Object.defineProperty(globalThis, "localStorage", savedStorage);
		else delete globalThis.localStorage;
	}
}
