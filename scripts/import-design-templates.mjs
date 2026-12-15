// Maintainer-only import. Update the revision/digests and re-review licenses and
// resource types before importing a newer catalog. This script never runs upstream code.
// Usage: node scripts/import-design-templates.mjs [--input-dir <verified-downloads>]
// The optional directory contains the five source files named in `inputs` below.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const revision = "1694b21961ad61279a91da448a07d092f509b72c";
const repo = "openvetta/vetta-design-templates";
const repository = `https://github.com/${repo}`;
const awesome = "https://github.com/VoltAgent/awesome-design-md";
const styleKit = "https://www.stylekit.top";
const styleKitEntries = new Set(["geometric-bold", "claymorphism", "glassmorphism"]);
const ccBy = "https://creativecommons.org/licenses/by/4.0/";
const api = "https://api.github.com/repos";
const output = new URL("../src/core/design-template-data.json", import.meta.url);

function githubInput(path, blob) {
	return [
		`https://raw.githubusercontent.com/${repo}/${revision}/${path}`,
		`${api}/${repo}/contents/${path}?ref=${revision}`,
		`https://cdn.jsdelivr.net/gh/${repo}@${revision}/${path}`,
		`${api}/${repo}/git/blobs/${blob}`,
	];
}

const inputs = {
	catalog: ["design-templates.json", "d968d798e1719a44c28a6c9f98ba1e44177d05bd564f5b951b1a551af7682bfe",
		githubInput(".vetta/design-templates.json", "6d07cb5b43d04aac5ff26d3771fc3eb900d1751b")],
	vettaLicense: ["vetta-MIT.txt", "d3864c652cb4502261f88419f5debc4161787781cfa0bfd5cbe602e64c68350c",
		githubInput("LICENSE", "bcb44354ff0661363abd4070200b5627a16b4bd2")],
	awesomeLicense: ["awesome-design-md-MIT.txt", "6d4bdc9a9cf30e7beb593475fdcdbf29f981ea6bd7923f202866145409f87b44",
		[`${api}/VoltAgent/awesome-design-md/git/blobs/5cea5d78a41df83eafe1fb9fc0710675a5b7acf6`]],
	styleKitLicense: ["stylekit-MIT.txt", "dcd1e458e3d212d23f54c63dddf91dee8c1b09339f60c44afedf3be1e078c828",
		[`${api}/AnxForever/stylekit/git/blobs/cf02802c6bc26475084869bf3ad8cf117ab5788f`]],
	ccLicense: ["CC-BY-4.0.txt", "9ba9550ad48438d0836ddab3da480b3b69ffa0aac7b7878b5a0039e7ab429411",
		[`${ccBy}legalcode.txt`]],
};

const utf8 = new TextDecoder("utf-8", { fatal: true });
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function loadInput([name, expected, urls], dir) {
	if (dir) {
		const bytes = await readFile(resolve(dir, name));
		if (digest(bytes) !== expected) throw new Error(`${name}: 本地文件的 SHA-256 与固定版本不符`);
		return utf8.decode(bytes);
	}

	const errors = [];
	for (const url of [...urls, ...urls]) {
		try {
			const response = await fetch(url, {
				headers: url.startsWith(api) ? { Accept: "application/vnd.github.raw+json" } : {},
				signal: AbortSignal.timeout(url.includes("raw.githubusercontent.com") ? 15_000 : 75_000),
			});
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`HTTP ${response.status}`);
			}
			let bytes = Buffer.from(await response.arrayBuffer());
			if (digest(bytes) !== expected && url.startsWith(api)) {
				// The contents/blob APIs can also return a base64 JSON envelope.
				const envelope = JSON.parse(utf8.decode(bytes));
				if (envelope.encoding === "base64" && typeof envelope.content === "string") {
					bytes = Buffer.from(envelope.content, "base64");
				}
			}
			if (digest(bytes) !== expected) throw new Error("SHA-256 与固定版本不符");
			return utf8.decode(bytes);
		} catch (error) {
			errors.push(`${url}: ${error.message}`);
		}
	}
	throw new Error(`${name} 下载失败：\n${errors.join("\n")}`);
}

const allowedFunctions = new Set([
	"rgb", "rgba", "cubic-bezier", "steps", "radial-gradient", "linear-gradient", "repeating-linear-gradient", "var",
]);

function isTokenValue(value) {
	if (!value || value.length > 2000) return false;
	// No CSS escapes, URLs (including data:), at-rules, or arbitrary functions.
	// Quotes only enclose simple installed font family names, not asset paths.
	const token = /\s+|"[a-z0-9 -]+"|'[a-z0-9 -]+'|#[a-f0-9]{3,8}|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[a-z]+|%)?|([a-z-][a-z0-9-]*)\(|[a-z-][a-z0-9-]*|[,/)]/iy;
	let depth = 0;
	while (token.lastIndex < value.length) {
		const match = token.exec(value);
		if (!match) return false;
		if (match[1]) {
			if (!allowedFunctions.has(match[1].toLowerCase())) return false;
			depth++;
		} else if (match[0] === ")" && --depth < 0) return false;
	}
	return depth === 0;
}

function sanitizeTheme(css, id) {
	const source = css.replace(/\/\*[\s\S]*?\*\//g, "").trim();
	const block = /\s*(@theme|\[data-theme="dark"\])\s*\{([^{}]*)\}/gy;
	const blocks = new Map();
	const removed = [];
	while (block.lastIndex < source.length) {
		const rule = block.exec(source);
		if (!rule || blocks.has(rule[1])) throw new Error(`${id}: 未审查的 CSS 规则或重复 token 块`);
		const props = new Map();
		const body = rule[2].trim();
		// Consume quoted values whole; the omitted grain image contains a semicolon
		// inside its data URI, which is not a declaration separator.
		const declaration = /\s*(--[a-z][a-z0-9-]*)\s*:\s*((?:"[^"\\]*"|'[^'\\]*'|[^;"'\\])+);/gy;
		while (declaration.lastIndex < body.length) {
			const match = declaration.exec(body);
			if (!match || props.has(match[1])) throw new Error(`${id}: 非法或重复的 CSS token 声明`);
			const value = match[2].trim().replace(/\s+/g, " ");
			if (isTokenValue(value)) props.set(match[1], value);
			else removed.push(match[1]);
		}
		blocks.set(rule[1], props);
	}
	const tokens = blocks.get("@theme");
	if (!tokens?.size) throw new Error(`${id}: 缺少离线 @theme tokens`);
	for (const props of blocks.values()) {
		for (const value of props.values()) {
			for (const ref of value.matchAll(/\bvar\(([^()]*)\)/gi)) {
				if (!tokens.has(ref[1].trim())) throw new Error(`${id}: 变量未指向本地主题 token：${ref[0]}`);
			}
		}
	}

	const color = (role) => {
		const value = tokens.get(`--color-${role}`);
		if (!/^#[a-f0-9]{6}$/i.test(value ?? "")) throw new Error(`${id}: 缺少 #rrggbb 色值：${role}`);
		return value.toLowerCase();
	};
	const background = color("surface");
	const foreground = color("surface-foreground");
	const primary = color("primary");
	const accent = color("accent");
	// Two styles reuse the background or ink for --color-accent; their actual
	// contrasting action color is --color-primary (not an invented swatch).
	const highlight = accent === background || accent === foreground ? primary : accent;
	const palette = [background, foreground, highlight];
	if (new Set(palette).size !== 3) throw new Error(`${id}: 缺少独立的背景、正文或强调色`);
	for (const key of ["primary", "accent", "surface-raised", "muted", "border", "danger"]) {
		const value = tokens.get(`--color-${key}`)?.toLowerCase();
		if (/^#[a-f0-9]{6}$/.test(value ?? "") && !palette.includes(value)) palette.push(value);
	}

	const themeCss = [...blocks].filter(([, props]) => props.size).map(([selector, props]) => (
		`${selector} {\n${[...props].map(([name, value]) => `\t${name}: ${value};`).join("\n")}\n}`
	)).join("\n\n") + "\n";
	if (removed.length) console.log(`${id}: 移除非离线 token ${removed.join(", ")}`);
	return { palette, themeCss };
}

function designSpec(md, id) {
	if (id === "ios-liquid-glass") {
		// Keep the design guidance, not the optional React integration or code samples.
		md = md
			.replace(/\n\nCove is a phone desk[\s\S]*?(?=\n## Atmosphere)/, "\n\nCove is a phone desk for a local coding agent. The reference uses Glisse 0.6.0 by Kelvin Zhang (MIT); that library and the example app are not included here.\n")
			.replace(' "Don\'t use Liquid Glass in the content layer."', "")
			.replace(/\n### Runtime\n[\s\S]*?(?=\n### Public inventory)/, "")
			.replace(/\n### Props, states, and composition\n[\s\S]*?(?=\n### What the app owns)/, "")
			.replace(/^- Don't rebuild a glass button.*$/m, "- Keep frost and refraction on controls, not grouped content. When working offline without Glisse, use an opaque, legible control surface as the fallback.")
			.replace(/\n## Licensing\n[\s\S]*$/, "");
	}
	if (id === "diffuse-gradient") {
		md = md.replace(/^- \*\*Grain:\*\* .*$/m, "- **Grain:** optional in this offline edition. The upstream bitmap is not bundled; omit the overlay rather than load an image.");
	}
	const prose = md.replace(/`[^`\n]*`/g, "");
	if (!md.startsWith("# ") || /^\s*(?:`{3,}|~{3,})/m.test(md) || /<\/?[a-z!]|!\[|\]\(\s*(?:javascript|data):/i.test(prose)) {
		throw new Error(`${id}: DESIGN.md 含需人工审查的 HTML、图片或代码块`);
	}
	return md.replace(/^(# [^\n]+)\n+/, "$1\n\n> FloWork offline edition: design guidance and tokens only. References to demos describe upstream examples. Demos, images, font files, and integrations are not included.\n\n").trimEnd() + "\n";
}

function inlineResource(template, role, path) {
	const resource = template.resources?.find((item) => item.role === role && item.path === path);
	if (template.assets?.[role] !== path || resource?.encoding !== "text" || typeof resource.content !== "string"
		|| Buffer.byteLength(resource.content) !== resource.bytes || !resource.content.trim()) {
		throw new Error(`${template.slug}: 缺少完整的内联 ${path}`);
	}
	return resource.content;
}

function attribution(t) {
	const o = t.origin;
	if (t.license === "CC-BY-4.0" && styleKitEntries.has(t.slug) && o?.upstream === styleKit && o.sourceUrl?.startsWith(`${styleKit}/`)) {
		return { author: "Vetta / AnxForever (StyleKit)", notice: `${o.note}\nOriginal StyleKit guide by AnxForever: ${o.sourceUrl}\nVetta adaptation: CC BY 4.0 (${ccBy}); the StyleKit repository also carries its MIT notice. FloWork retains the design text and extracts offline-only tokens; previews and other assets are omitted.` };
	}
	if (t.license !== "MIT" || !o?.note) return null;
	if (o.upstream === awesome) {
		return { author: "Vetta / VoltAgent", notice: `${o.note}\nOriginal source: ${awesome}. Retain both Vetta and VoltAgent MIT notices.` };
	}
	if (t.slug === "meadow-buddies" && o.upstream === repository) {
		// Only Vetta's licensed written spec and theme tokens, not the unknown
		// reference, the reconstruction markup, or any of its illustrations.
		return { author: "Vetta", notice: `${o.note} FloWork uses only the written spec and theme tokens.` };
	}
	const author = t.author || o.author;
	if (author !== "Grok Bot" && author !== "vetta") return null;
	return { author, notice: [o.note, o.sourceUrl && `Design reference: ${o.sourceUrl}`].filter(Boolean).join("\n") };
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--input-dir" || !args[1])) {
	throw new Error("用法：node scripts/import-design-templates.mjs [--input-dir <目录>]");
}
const files = Object.fromEntries(await Promise.all(Object.entries(inputs).map(async ([key, input]) => [key, await loadInput(input, args[1])])));
const catalog = JSON.parse(files.catalog);
if (catalog.schemaVersion !== 1 || catalog.repository !== repository || !Array.isArray(catalog.templates)) {
	throw new Error("Open Vetta 目录格式不符，需人工审查");
}
const templates = [];
const seen = new Set();
for (const t of catalog.templates) {
	const credit = t.kind === "design-system" && attribution(t);
	if (!credit) {
		console.warn(`跳过 ${t.slug}: 无已审查的风格和许可来源 (${t.kind}, ${t.license})`);
		continue;
	}
	const id = t.slug;
	if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || seen.has(id) || !["light", "dark"].includes(t.vibe)
		|| [t.name, t.blurb, t.category].some((value) => typeof value !== "string" || !value.trim())) {
		throw new Error(`风格条目无效或重复：${id}`);
	}
	seen.add(id);
	const { palette, themeCss } = sanitizeTheme(inlineResource(t, "theme", "theme.css"), id);
	templates.push({
		id, name: t.name, description: t.blurb, category: t.category, vibe: t.vibe, palette,
		source: `${repository}/tree/${revision}/templates/${id}`, author: credit.author, license: t.license,
		designMd: designSpec(inlineResource(t, "spec", "DESIGN.md"), id), themeCss, notice: credit.notice,
	});
}
if (!templates.length) throw new Error("未找到合规的离线设计风格");
const licenseText = [
	files.vettaLicense,
	`--- VoltAgent / awesome-design-md (MIT) ---\n${files.awesomeLicense}`,
	`--- AnxForever / StyleKit (MIT) ---\n${files.styleKitLicense}`,
	`--- Creative Commons Attribution 4.0 International (${ccBy}) ---\n${files.ccLicense}`,
].join("\n");
await writeFile(output, `${JSON.stringify({ revision, licenseText, templates }, null, 2)}\n`, "utf8");
console.log(`已导入 ${templates.length}/${catalog.templates.length} 个真实风格 → src/core/design-template-data.json (${revision})`);
