/**
 * 能力市场服务：内置官方目录 + 自定义 HTTPS JSON 目录来源（本地缓存）+ 安装状态与安装 / 更新 / 卸载。
 * 安装只写资源 Markdown 到用户配置目录或项目 .pi，不执行任何安装脚本。
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	MARKETPLACE_CATEGORIES,
	MARKETPLACE_REMOTE_VERSION,
	type MarketplaceCatalogResult,
	type MarketplaceCategory,
	type MarketplaceEntry,
	type MarketplaceInstallInfo,
	type MarketplaceSourceInfo,
} from "@shared/marketplace";
import { MARKETPLACE_CATALOG, type CatalogEntry } from "./marketplace-catalog";
import { getProjectTrust, isProjectTrusted, setProjectTrust } from "./trust";

const OFFICIAL_SOURCE_ID = "official";
const OFFICIAL_SOURCE_NAME = "官方精选";
const MAX_CATALOG_BYTES = 1024 * 1024;
const MAX_REMOTE_ENTRIES = 100;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_FILE_BYTES = 512 * 1024;
const MAX_TAGS = 10;
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,47}$/;
const CATEGORY_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SOURCE_ID_RE = /^[a-z0-9-]{3,64}$/;

interface InstalledRecord {
	kind: "skill" | "prompt";
	version: string;
	path: string;
	installedAt: number;
}

interface MarketplaceState {
	version: 1;
	items: Record<string, InstalledRecord>;
}

interface SourceConfig {
	id: string;
	url: string;
	name: string;
	addedAt: number;
}

interface RemoteCatalogNormalized {
	version: 1;
	name: string;
	categories: MarketplaceCategory[];
	entries: CatalogEntry[];
}

interface LoadedEntry {
	entry: CatalogEntry;
	sourceId: string;
	sourceName: string;
	official: boolean;
}

function emptyState(): MarketplaceState {
	return { version: 1, items: {} };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function samePath(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function localProject(cwd: unknown, requireTrust: boolean): string {
	if (typeof cwd !== "string" || !cwd.trim()) throw new Error("请先打开一个本地项目，再使用项目级能力。");
	const abs = resolve(cwd);
	if (!existsSync(abs)) throw new Error("当前项目目录不存在。");
	if (requireTrust) {
		const trust = getProjectTrust(abs);
		if (trust.state === "untrusted") throw new Error("请先在「技能与扩展」中信任当前项目，再安装项目级能力。");
		// 空白项目原本不需要信任；写入项目级能力后记录明确信任决定，避免新资源立刻变为未信任状态。
		if (trust.state === "not_needed") setProjectTrust(abs, true);
	}
	return abs;
}

function existingProject(cwd: unknown): string | undefined {
	if (typeof cwd !== "string" || !cwd.trim()) return undefined;
	const abs = resolve(cwd);
	return existsSync(abs) ? abs : undefined;
}

function statePath(scope: "user" | "project", cwd?: string): string {
	return scope === "user" ? join(getAgentDir(), "marketplace-installed.json") : join(cwd as string, ".pi", "marketplace-installed.json");
}

function resourceRoot(scope: "user" | "project", cwd: string | undefined, kind: "skill" | "prompt"): string {
	const base = scope === "user" ? getAgentDir() : join(cwd as string, ".pi");
	return join(base, kind === "skill" ? "skills" : "prompts");
}

function targetPathFor(scope: "user" | "project", cwd: string | undefined, kind: "skill" | "prompt", id: string): string {
	const root = resourceRoot(scope, cwd, kind);
	return kind === "skill" ? join(root, id) : join(root, `${id}.md`);
}

function inside(parent: string, child: string): boolean {
	const rel = relative(resolve(parent), resolve(child));
	return rel !== "" && !rel.startsWith("..") && !/^[a-zA-Z]:/.test(rel);
}

function safeRelative(path: string): string {
	if (!path || path.length > 180 || path.includes("\\") || path.startsWith("/") || path.includes("\0")) throw new Error("目录包含不安全文件路径。");
	const segments = path.split("/");
	if (segments.some((segment) => !segment || segment === "." || segment === "..")) throw new Error("目录包含不安全文件路径。");
	return path;
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${randomUUID()}.tmp`;
	await writeFile(temp, `${JSON.stringify(data, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	await rm(file, { force: true });
	await rename(temp, file);
}

async function readState(file: string): Promise<MarketplaceState> {
	try {
		const raw = JSON.parse(await readFile(file, "utf8")) as Partial<MarketplaceState>;
		if (!raw || raw.version !== 1 || !raw.items || typeof raw.items !== "object" || Array.isArray(raw.items)) return emptyState();
		return { version: 1, items: raw.items as Record<string, InstalledRecord> };
	} catch {
		return emptyState();
	}
}

function sourcesPath(): string {
	return join(getAgentDir(), "marketplace-sources.json");
}

async function readSources(): Promise<SourceConfig[]> {
	try {
		const raw = JSON.parse(await readFile(sourcesPath(), "utf8")) as { version?: unknown; sources?: unknown };
		if (!raw || raw.version !== 1 || !Array.isArray(raw.sources)) return [];
		const seen = new Set<string>();
		const result: SourceConfig[] = [];
		for (const item of raw.sources) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const value = item as Record<string, unknown>;
			if (typeof value.id !== "string" || value.id === OFFICIAL_SOURCE_ID || !SOURCE_ID_RE.test(value.id) || seen.has(value.id)) continue;
			if (typeof value.url !== "string") continue;
			let url: string;
			try { url = normalizeRemoteUrl(value.url); } catch { continue; }
			const name = typeof value.name === "string" && value.name.trim() ? value.name.trim().slice(0, 80) : new URL(url).hostname.slice(0, 80);
			const addedAt = typeof value.addedAt === "number" && Number.isFinite(value.addedAt) ? value.addedAt : 0;
			seen.add(value.id);
			result.push({ id: value.id, url, name, addedAt });
		}
		return result;
	} catch {
		return [];
	}
}

function writeSources(sources: SourceConfig[]): Promise<void> {
	return writeJsonAtomic(sourcesPath(), { version: 1, sources });
}

function normalizeRemoteUrl(raw: string): string {
	if (typeof raw !== "string" || !raw.trim()) throw new Error("请填写目录地址。");
	if (raw.length > 2048) throw new Error("目录地址过长。");
	let url: URL;
	try { url = new URL(raw.trim()); } catch { throw new Error("目录地址无效，请填写 HTTPS JSON 地址。"); }
	if (url.username || url.password) throw new Error("目录地址不能包含凭据。");
	const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url.protocol !== "https:" && !localHttp) throw new Error("目录地址必须使用 HTTPS（本地测试允许 localhost HTTP）。");
	url.hash = "";
	return url.toString();
}

function sourceIdFor(url: string): string {
	return `custom-${createHash("sha256").update(url, "utf8").digest("hex").slice(0, 12)}`;
}

function cacheFile(sourceId: string): string {
	return join(getAgentDir(), "marketplace-cache", `${sourceId}.json`);
}

function fieldString(value: unknown, min: number, max: number, label: string): string {
	if (typeof value !== "string") throw new Error(`${label}必须是文本。`);
	const text = value.trim();
	if (text.length < min || text.length > max) throw new Error(`${label}长度需为 ${min}–${max} 个字符。`);
	return text;
}

function validateRemoteCatalog(raw: unknown, fallbackName: string): RemoteCatalogNormalized {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("目录 JSON 顶层必须是对象。");
	const root = raw as Record<string, unknown>;
	if (root.version !== MARKETPLACE_REMOTE_VERSION) throw new Error(`不支持的目录格式版本（需要 version: ${MARKETPLACE_REMOTE_VERSION}）。`);
	const name = typeof root.name === "string" && root.name.trim() ? root.name.trim().slice(0, 80) : fallbackName.slice(0, 80);
	const categories: MarketplaceCategory[] = [];
	if (root.categories !== undefined) {
		if (!Array.isArray(root.categories) || root.categories.length > 30) throw new Error("目录 categories 需为最多 30 项的数组。");
		for (const item of root.categories) {
			if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("目录 categories 项格式无效。");
			const value = item as Record<string, unknown>;
			if (typeof value.id !== "string" || !CATEGORY_RE.test(value.id)) throw new Error("目录分类 id 无效。");
			const label = fieldString(value.label, 1, 40, "目录分类名称");
			if (!categories.some((category) => category.id === value.id)) categories.push({ id: value.id, label });
		}
	}
	if (!Array.isArray(root.entries) || root.entries.length < 1 || root.entries.length > MAX_REMOTE_ENTRIES) {
		throw new Error(`目录 entries 需为包含 1–${MAX_REMOTE_ENTRIES} 个能力条目的数组。`);
	}
	const seen = new Set<string>();
	const entries: CatalogEntry[] = [];
	for (const item of root.entries) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("目录条目格式无效。");
		const value = item as Record<string, unknown>;
		const id = fieldString(value.id, 2, 48, "能力 id");
		if (!ID_RE.test(id)) throw new Error(`能力 id「${id}」只能使用小写字母、数字、点、下划线和连字符。`);
		if (seen.has(id)) throw new Error(`目录内能力 id 重复：${id}`);
		seen.add(id);
		if (value.kind !== "skill" && value.kind !== "prompt") throw new Error(`能力「${id}」的 kind 必须是 skill 或 prompt。`);
		const kind = value.kind;
		const entryName = fieldString(value.name, 1, 80, `能力「${id}」名称`);
		const category = fieldString(value.category, 1, 40, `能力「${id}」分类`);
		if (!CATEGORY_RE.test(category)) throw new Error(`能力「${id}」的 category 只能使用小写字母、数字、下划线和连字符。`);
		const description = fieldString(value.description, 1, 500, `能力「${id}」描述`);
		const version = fieldString(value.version, 1, 32, `能力「${id}」版本`);
		const author = fieldString(value.author, 1, 80, `能力「${id}」作者`);
		const license = fieldString(value.license, 1, 40, `能力「${id}」许可`);
		const tags: string[] = [];
		if (value.tags !== undefined) {
			if (!Array.isArray(value.tags) || value.tags.length > MAX_TAGS) throw new Error(`能力「${id}」标签最多 ${MAX_TAGS} 个。`);
			for (const tag of value.tags) {
				if (typeof tag !== "string" || !tag.trim() || tag.trim().length > 30) throw new Error(`能力「${id}」标签格式无效。`);
				const clean = tag.trim();
				if (!tags.includes(clean)) tags.push(clean);
			}
		}
		if (!Array.isArray(value.files) || value.files.length < 1 || value.files.length > 20) throw new Error(`能力「${id}」需包含 1–20 个文件。`);
		const files: Array<{ path: string; content: string }> = [];
		const filePaths = new Set<string>();
		let totalBytes = 0;
		for (const file of value.files) {
			if (!file || typeof file !== "object" || Array.isArray(file)) throw new Error(`能力「${id}」文件格式无效。`);
			const fileValue = file as Record<string, unknown>;
			const path = safeRelative(fieldString(fileValue.path, 1, 180, `能力「${id}」文件路径`));
			if (filePaths.has(path)) throw new Error(`能力「${id}」文件路径重复：${path}`);
			if (typeof fileValue.content !== "string") throw new Error(`能力「${id}」文件 ${path} 缺少文本内容。`);
			const bytes = Buffer.byteLength(fileValue.content, "utf8");
			if (bytes > MAX_FILE_BYTES) throw new Error(`能力「${id}」文件 ${path} 超过 256 KB 上限。`);
			totalBytes += bytes;
			if (totalBytes > MAX_TOTAL_FILE_BYTES) throw new Error(`能力「${id}」文件总大小超过 512 KB 上限。`);
			filePaths.add(path);
			files.push({ path, content: fileValue.content });
		}
		if (kind === "skill" && !filePaths.has("SKILL.md")) throw new Error(`技能「${id}」必须包含 SKILL.md。`);
		if (kind === "prompt" && (files.length !== 1 || !/^[^/]+\.md$/i.test(files[0]!.path))) throw new Error(`提示模板「${id}」必须只包含一个 .md 文件。`);
		if (!categories.some((categoryItem) => categoryItem.id === category)) categories.push({ id: category, label: category });
		entries.push({ id, kind, name: entryName, category, description, version, author, license, tags, files });
	}
	return { version: 1, name, categories, entries };
}

async function fetchRemoteCatalogText(url: string): Promise<string> {
	let current = url;
	let response: Response | undefined;
	for (let hop = 0; hop <= 3; hop += 1) {
		try {
			response = await fetch(current, {
				headers: { Accept: "application/json", "User-Agent": "FloWork Marketplace" },
				redirect: "manual",
				signal: AbortSignal.timeout(15_000),
			});
		} catch (error) {
			throw new Error(`无法获取目录：${errorText(error)}`);
		}
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			if (hop === 3) throw new Error("目录地址重定向次数过多。");
			const location = response.headers.get("location");
			if (!location) throw new Error("目录重定向缺少目标地址。");
			try { current = normalizeRemoteUrl(new URL(location, current).toString()); }
			catch { throw new Error("目录重定向目标必须使用 HTTPS（本地测试允许 localhost HTTP）。"); }
			continue;
		}
		break;
	}
	if (!response) throw new Error("无法获取目录。");
	if (!response.ok) throw new Error(`目录请求失败（HTTP ${response.status}）。`);
	if (!response.body) {
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.length > MAX_CATALOG_BYTES) throw new Error("目录文件超过 1 MB 上限。");
		return buffer.toString("utf8");
	}
	const reader = response.body.getReader();
	const chunks: Buffer[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > MAX_CATALOG_BYTES) {
				await reader.cancel().catch(() => undefined);
				throw new Error("目录文件超过 1 MB 上限。");
			}
			chunks.push(Buffer.from(value));
		}
	} finally { reader.releaseLock(); }
	return Buffer.concat(chunks).toString("utf8");
}

async function fetchRemoteCatalog(source: SourceConfig): Promise<RemoteCatalogNormalized> {
	const text = await fetchRemoteCatalogText(source.url);
	let raw: unknown;
	try { raw = JSON.parse(text); } catch { throw new Error("目录文件不是有效的 JSON。"); }
	return validateRemoteCatalog(raw, source.name || new URL(source.url).hostname);
}

async function writeCache(source: SourceConfig, catalog: RemoteCatalogNormalized): Promise<number> {
	const fetchedAt = Date.now();
	await writeJsonAtomic(cacheFile(source.id), { version: 1, fetchedAt, catalog });
	return fetchedAt;
}

async function readCache(source: SourceConfig): Promise<{ catalog: RemoteCatalogNormalized; fetchedAt: number } | null> {
	try {
		const raw = JSON.parse(await readFile(cacheFile(source.id), "utf8")) as { version?: unknown; fetchedAt?: unknown; catalog?: unknown };
		if (!raw || raw.version !== 1 || typeof raw.fetchedAt !== "number" || !raw.catalog) return null;
		return { catalog: validateRemoteCatalog(raw.catalog, source.name), fetchedAt: raw.fetchedAt };
	} catch {
		return null;
	}
}

function entryTargetPath(scope: "user" | "project", cwd: string | undefined, entry: CatalogEntry): string {
	return targetPathFor(scope, cwd, entry.kind, entry.id);
}

async function installsForEntry(entry: CatalogEntry, projectCwd: string | undefined, userState: MarketplaceState, projectState: MarketplaceState): Promise<MarketplaceInstallInfo[]> {
	const result: MarketplaceInstallInfo[] = [];
	const collect = async (scope: "user" | "project", state: MarketplaceState, projectCwdArg?: string) => {
		const record = state.items[entry.id];
		if (!record || record.kind !== entry.kind) return;
		const target = entryTargetPath(scope, projectCwdArg, entry);
		if (!samePath(record.path, target)) return;
		const info = await lstat(target).catch(() => null);
		if (!info) return;
		result.push({ scope, version: record.version, path: record.path, updateAvailable: record.version !== entry.version });
	};
	await collect("user", userState);
	if (projectCwd) await collect("project", projectState, projectCwd);
	return result;
}

function officialEntries(): LoadedEntry[] {
	return MARKETPLACE_CATALOG.map((entry) => ({ entry, sourceId: OFFICIAL_SOURCE_ID, sourceName: OFFICIAL_SOURCE_NAME, official: true }));
}

async function cachedEntriesFor(source: SourceConfig): Promise<{ entry: CatalogEntry; sourceId: string; sourceName: string; official: boolean }[]> {
	const cache = await readCache(source);
	if (!cache) return [];
	return cache.catalog.entries.map((entry) => ({ entry, sourceId: source.id, sourceName: source.name, official: false }));
}

async function catalogMarketplaceInternal(cwd?: string, sourceErrors?: Map<string, string>): Promise<MarketplaceCatalogResult> {
	const projectCwd = existingProject(cwd);
	const projectTrusted = projectCwd ? isProjectTrusted(projectCwd) : false;
	const categories: MarketplaceCategory[] = MARKETPLACE_CATEGORIES.map((item) => ({ ...item }));
	const combined: LoadedEntry[] = officialEntries();
	const sourcesInfo: MarketplaceSourceInfo[] = [{ id: OFFICIAL_SOURCE_ID, name: OFFICIAL_SOURCE_NAME, builtIn: true, entryCount: MARKETPLACE_CATALOG.length }];
	const sources = await readSources();
	for (const source of sources) {
		const info: MarketplaceSourceInfo = { id: source.id, name: source.name, url: source.url, builtIn: false, entryCount: 0 };
		const syncError = sourceErrors?.get(source.id);
		let loaded = false;
		try {
			const cache = await readCache(source);
			if (cache) {
				for (const category of cache.catalog.categories) if (!categories.some((item) => item.id === category.id)) categories.push({ ...category });
				for (const entry of cache.catalog.entries) {
					combined.push({ entry, sourceId: source.id, sourceName: source.name, official: false });
					info.entryCount += 1;
					if (!categories.some((item) => item.id === entry.category)) categories.push({ id: entry.category, label: entry.category });
				}
				info.updatedAt = cache.fetchedAt;
				loaded = true;
			}
		} catch (error) {
			info.error = errorText(error);
		}
		if (syncError) info.error = syncError;
		else if (!loaded && !info.error) info.error = "目录尚未同步或缓存不可用。";
		sourcesInfo.push(info);
	}
	const userState = await readState(statePath("user"));
	const projectState = projectCwd ? await readState(statePath("project", projectCwd)) : emptyState();
	const entries: MarketplaceEntry[] = [];
	for (const item of combined) {
		entries.push({
			id: item.entry.id, kind: item.entry.kind, name: item.entry.name, category: item.entry.category,
			description: item.entry.description, version: item.entry.version, author: item.entry.author, license: item.entry.license,
			tags: [...item.entry.tags], sourceId: item.sourceId, sourceName: item.sourceName, official: item.official,
			installs: await installsForEntry(item.entry, projectCwd, userState, projectState),
		});
	}
	return { entries, categories, sources: sourcesInfo, projectTrusted };
}

export async function catalogMarketplace(cwd?: string): Promise<MarketplaceCatalogResult> {
	return catalogMarketplaceInternal(cwd);
}

export async function addMarketplaceSource(rawUrl: unknown, rawName?: unknown): Promise<{ source: MarketplaceSourceInfo }> {
	if (typeof rawUrl !== "string") throw new Error("请填写目录地址。");
	const url = normalizeRemoteUrl(rawUrl);
	const requestedName = typeof rawName === "string" && rawName.trim() ? rawName.trim().slice(0, 80) : "";
	const sources = await readSources();
	if (sources.some((source) => source.url === url)) throw new Error("该目录来源已经添加。");
	const id = sourceIdFor(url);
	if (sources.some((source) => source.id === id)) throw new Error("该目录来源已经添加。");
	const fallback = requestedName || new URL(url).hostname;
	const source: SourceConfig = { id, url, name: fallback, addedAt: Date.now() };
	const catalog = await fetchRemoteCatalog(source);
	const sourceName = requestedName || catalog.name || fallback;
	const reserved = new Set<string>(MARKETPLACE_CATALOG.map((entry) => entry.id));
	for (const other of sources) {
		const cached = await readCache(other);
		for (const entry of cached?.catalog.entries ?? []) reserved.add(entry.id);
	}
	for (const entry of catalog.entries) {
		if (reserved.has(entry.id)) throw new Error(`能力 id「${entry.id}」与已有目录冲突。`);
	}
	const savedSource: SourceConfig = { ...source, name: sourceName };
	const fetchedAt = await writeCache(savedSource, catalog);
	try {
		await writeSources([...sources, savedSource]);
	} catch (error) {
		await rm(cacheFile(savedSource.id), { force: true }).catch(() => undefined);
		throw error;
	}
	return { source: { id: savedSource.id, name: savedSource.name, url: savedSource.url, builtIn: false, entryCount: catalog.entries.length, updatedAt: fetchedAt } };
}

export async function removeMarketplaceSource(rawId: unknown): Promise<void> {
	if (typeof rawId !== "string" || !SOURCE_ID_RE.test(rawId)) throw new Error("目录来源标识无效。");
	if (rawId === OFFICIAL_SOURCE_ID) throw new Error("内置官方目录不能移除。");
	const sources = await readSources();
	if (!sources.some((source) => source.id === rawId)) throw new Error("目录来源不存在。");
	await writeSources(sources.filter((source) => source.id !== rawId));
	await rm(cacheFile(rawId), { force: true }).catch(() => undefined);
}

export async function syncMarketplace(cwd?: string, rawSourceId?: unknown): Promise<MarketplaceCatalogResult> {
	const sources = await readSources();
	let targetIds: Set<string>;
	if (rawSourceId !== undefined) {
		if (typeof rawSourceId !== "string" || !sources.some((source) => source.id === rawSourceId)) throw new Error("目录来源不存在。");
		targetIds = new Set([rawSourceId]);
	} else {
		targetIds = new Set(sources.map((source) => source.id));
	}
	const errors = new Map<string, string>();
	if (!sources.length) return catalogMarketplaceInternal(cwd, errors);
	const oldCaches = new Map<string, RemoteCatalogNormalized | null>();
	for (const source of sources) oldCaches.set(source.id, (await readCache(source))?.catalog ?? null);
	const reserved = new Map<string, string>();
	for (const entry of MARKETPLACE_CATALOG) reserved.set(entry.id, OFFICIAL_SOURCE_ID);
	for (const source of sources) {
		for (const entry of oldCaches.get(source.id)?.entries ?? []) {
			if (!reserved.has(entry.id)) reserved.set(entry.id, source.id);
		}
	}
	const releaseSource = (sourceId: string) => {
		for (const [id, owner] of reserved) if (owner === sourceId) reserved.delete(id);
	};
	const restoreSource = (sourceId: string) => {
		for (const entry of oldCaches.get(sourceId)?.entries ?? []) {
			if (!reserved.has(entry.id)) reserved.set(entry.id, sourceId);
		}
	};
	const ordered = sources.filter((source) => targetIds.has(source.id));
	for (const source of ordered) {
		releaseSource(source.id);
		try {
			const catalog = await fetchRemoteCatalog(source);
			for (const entry of catalog.entries) {
				const owner = reserved.get(entry.id);
				if (owner) throw new Error(`能力 id「${entry.id}」与${owner === OFFICIAL_SOURCE_ID ? "官方目录" : "其它目录来源"}冲突。`);
			}
			await writeCache(source, catalog);
			for (const entry of catalog.entries) reserved.set(entry.id, source.id);
		} catch (error) {
			errors.set(source.id, errorText(error));
			restoreSource(source.id);
		}
	}
	return catalogMarketplaceInternal(cwd, errors);
}

async function findCatalogEntry(rawId: unknown): Promise<CatalogEntry> {
	if (typeof rawId !== "string" || !ID_RE.test(rawId)) throw new Error("能力标识无效。");
	const builtIn = MARKETPLACE_CATALOG.find((entry) => entry.id === rawId);
	if (builtIn) return builtIn;
	for (const source of await readSources()) {
		const cached = await readCache(source);
		const found = cached?.catalog.entries.find((entry) => entry.id === rawId);
		if (found) return found;
	}
	throw new Error(`能力市场中不存在该能力：${rawId}`);
}

export async function installMarketplace(cwd: string | undefined, rawId: unknown, rawScope: unknown): Promise<{ path: string; name: string; version: string }> {
	const entry = await findCatalogEntry(rawId);
	if (rawScope !== "user" && rawScope !== "project") throw new Error("请选择安装范围。");
	const scope = rawScope;
	const projectCwd = scope === "project" ? localProject(cwd, true) : undefined;
	const stateFile = statePath(scope, projectCwd);
	const state = await readState(stateFile);
	const tracked = state.items[entry.id];
	const target = entryTargetPath(scope, projectCwd, entry);
	const root = resourceRoot(scope, projectCwd, entry.kind);
	if (!inside(root, target)) throw new Error("目标路径超出资源目录。");
	const existing = await lstat(target).then((info) => info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file").catch(() => "none");
	const owned = !!tracked && tracked.kind === entry.kind && samePath(tracked.path, target);
	if (existing !== "none") {
		if (!owned) throw new Error(`目标位置已存在同名资源：${target}`);
		if (existing === "link") throw new Error("目标位置是符号链接，已拒绝覆盖。");
		if (tracked.version === entry.version) throw new Error("该能力已安装为当前版本。");
	}
	await mkdir(root, { recursive: true });
	if (entry.kind === "skill") {
		const temp = join(root, `.${entry.id}-${randomUUID()}.tmp`);
		try {
			await mkdir(temp, { recursive: true });
			for (const file of entry.files) {
				const rel = safeRelative(file.path);
				const abs = join(temp, ...rel.split("/"));
				if (!inside(temp, abs)) throw new Error("目录包含不安全文件路径。");
				await mkdir(dirname(abs), { recursive: true });
				await writeFile(abs, file.content, "utf8");
			}
			if (existing !== "none") await rm(target, { recursive: true, force: true });
			await rename(temp, target);
		} catch (error) {
			await rm(temp, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}
	} else {
		if (entry.files.length !== 1) throw new Error("提示模板条目必须包含一个文件。");
		const temp = join(root, `.${entry.id}-${randomUUID()}.tmp`);
		try {
			await writeFile(temp, entry.files[0]!.content, "utf8");
			if (existing !== "none") await rm(target, { force: true });
			await rename(temp, target);
		} catch (error) {
			await rm(temp, { force: true }).catch(() => undefined);
			throw error;
		}
	}
	state.items[entry.id] = { kind: entry.kind, version: entry.version, path: target, installedAt: Date.now() };
	await writeJsonAtomic(stateFile, state);
	return { path: target, name: entry.id, version: entry.version };
}

export async function uninstallMarketplace(cwd: string | undefined, rawId: unknown, rawScope: unknown): Promise<void> {
	if (typeof rawId !== "string" || !ID_RE.test(rawId)) throw new Error("能力标识无效。");
	if (rawScope !== "user" && rawScope !== "project") throw new Error("请选择卸载范围。");
	const scope = rawScope;
	const projectCwd = scope === "project" ? localProject(cwd, false) : undefined;
	const stateFile = statePath(scope, projectCwd);
	const state = await readState(stateFile);
	const record = state.items[rawId];
	if (!record) throw new Error("该能力尚未安装到所选范围。");
	const target = targetPathFor(scope, projectCwd, record.kind, rawId);
	const root = resourceRoot(scope, projectCwd, record.kind);
	if (!inside(root, target)) throw new Error("目标路径超出资源目录。");
	if (samePath(record.path, target)) {
		const existing = await lstat(target).then((info) => info.isSymbolicLink() ? "link" : info.isDirectory() ? "dir" : "file").catch(() => "none");
		if (existing === "link") throw new Error("目标位置是符号链接，已拒绝删除。");
		if (existing === "dir") await rm(target, { recursive: true, force: true });
		else if (existing === "file") await rm(target, { force: true });
	}
	delete state.items[rawId];
	await writeJsonAtomic(stateFile, state);
}
