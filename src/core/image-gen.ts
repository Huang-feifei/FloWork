/**
 * 图片生成：读 models.json 里各供应商声明的图片模型，调用 OpenAI 兼容的
 * /images/generations（纯文生图）与 /images/edits（带参考图），把结果落到本机缓存目录。
 *
 * - 缓存目录：<pi agent dir>/images，同目录下有一份 index.json 记录提示词、模型、尺寸等元数据
 *   （图片文件本身不含这些信息，删除/列举都靠这份索引）；
 * - 凭据优先级与设置页一致：models.json 的 apiKey（支持 $环境变量名）→ 供应商相关的环境变量；
 * - 不写回任何配置，也不改动项目文件。
 */
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GeneratedImage, ImageModelInfo } from "@shared/protocol";
import { normalizeImageSize } from "@shared/image-size";
import { getPiAgentDir } from "./paths";

/** 单张图片的上限：接口返回超过这个大小就拒绝（避免把内存撑爆） */
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
/** 缓存目录里最多保留多少张；超出时按时间删最旧的 */
const MAX_CACHED_IMAGES = 200;
/** 图片请求超时：上游挂起时不要无限等待，用户也可手动取消 */
const GENERATION_TIMEOUT_MS = 180_000;

interface ProviderConfig {
	api?: string;
	baseUrl?: string;
	apiKey?: string;
	imageEnabled?: boolean;
	imageModels?: Array<{ id?: string; name?: string; sizes?: string[]; edits?: boolean; price?: number }>;
}

interface ImageIndex {
	version: 1;
	items: GeneratedImage[];
}

export function imageCacheDir(): string {
	return join(getPiAgentDir(), "images");
}

function indexPath(): string {
	return join(imageCacheDir(), "index.json");
}

/** 读取 models.json；不存在或解析失败时当作没有自定义供应商 */
async function readProviders(): Promise<Record<string, ProviderConfig>> {
	try {
		const text = await readFile(join(getPiAgentDir(), "models.json"), "utf8");
		const parsed = JSON.parse(text) as { providers?: Record<string, ProviderConfig> };
		return parsed.providers ?? {};
	} catch {
		return {};
	}
}

/** 解析 apiKey：支持 `$环境变量名`，其余按字面量 */
function resolveKey(provider: string, raw: string | undefined): string | undefined {
	if (!raw) {
		const env =
			process.env[`${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`] ??
			(provider === "openai" ? process.env.OPENAI_API_KEY : undefined);
		return env && env.trim() ? env.trim() : undefined;
	}
	const value = raw.trim();
	if (value.startsWith("$")) {
		const name = value.slice(1).trim();
		const env = process.env[name];
		if (!env) throw new Error(`环境变量 ${name} 没有值，无法调用图片接口`);
		return env.trim();
	}
	if (value.startsWith("!")) throw new Error("图片生成暂不支持用命令读取 API Key，请在自定义端点里直接填写或改成 $环境变量名");
	return value;
}

/** 已配置的图片模型（供生成工作台的下拉与设置页展示） */
export async function listImageModels(): Promise<ImageModelInfo[]> {
	const providers = await readProviders();
	const out: ImageModelInfo[] = [];
	for (const [provider, config] of Object.entries(providers)) {
		if (config.imageEnabled === false) continue;
		for (const model of config.imageModels ?? []) {
			const id = String(model.id ?? "").trim();
			if (!id) continue;
			out.push({
				key: `${provider}/${id}`,
				provider,
				id,
				name: String(model.name ?? id),
				sizes: Array.isArray(model.sizes) ? model.sizes.map(value => String(value).trim()).filter(Boolean) : [],
				edits: model.edits === true,
				price: typeof model.price === "number" ? model.price : undefined,
			});
		}
	}
	return out;
}

async function readIndex(): Promise<ImageIndex> {
	try {
		const text = await readFile(indexPath(), "utf8");
		const parsed = JSON.parse(text) as Partial<ImageIndex>;
		return { version: 1, items: Array.isArray(parsed.items) ? parsed.items : [] };
	} catch {
		return { version: 1, items: [] };
	}
}

async function writeIndex(index: ImageIndex): Promise<void> {
	await mkdir(imageCacheDir(), { recursive: true });
	const target = indexPath();
	const temp = `${target}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(index, null, "\t")}\n`, "utf8");
	await rename(temp, target);
}

/**
 * 主进程与 worker 的图片工具都可能同时修改图片库索引。
 * 用跨进程排他锁串行化「读索引 → 写文件 → 更新索引」，避免互相覆盖丢记录。
 */
async function withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
	const dir = imageCacheDir();
	await mkdir(dir, { recursive: true });
	const lockPath = join(dir, ".index.lock");
	const deadline = Date.now() + 8_000;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	while (!handle) {
		try {
			handle = await open(lockPath, "wx");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() > deadline) throw error;
			try {
				const info = await stat(lockPath);
				if (Date.now() - info.mtimeMs > 30_000) await rm(lockPath, { force: true });
			} catch {
				// 锁刚被释放或已被别的进程清理，直接重试
			}
			await new Promise((resolve) => setTimeout(resolve, 25 + Math.floor(Math.random() * 35)));
		}
	}
	try {
		return await fn();
	} finally {
		await handle.close().catch(() => undefined);
		await rm(lockPath, { force: true }).catch(() => undefined);
	}
}

/** 生成记录（新→旧） */
export async function listImages(): Promise<GeneratedImage[]> {
	const index = await readIndex();
	return [...index.items].sort((a, b) => b.createdAt - a.createdAt);
}

/** 图片内容（base64，不带 data URL 前缀）；id 必须存在于索引里 */
export async function readImage(id: string): Promise<{ id: string; mimeType: string; dataBase64: string; bytes: number }> {
	const index = await readIndex();
	const item = index.items.find((i) => i.id === id);
	if (!item) throw new Error("这张图片已经不在缓存里了");
	const data = await readFile(join(imageCacheDir(), item.id));
	return {
		id,
		mimeType: item.id.endsWith(".jpg") || item.id.endsWith(".jpeg") ? "image/jpeg" : "image/png",
		dataBase64: data.toString("base64"),
		bytes: data.byteLength,
	};
}

export async function removeImage(id: string): Promise<void> {
	await withIndexLock(async () => {
		const index = await readIndex();
		const item = index.items.find((i) => i.id === id);
		if (!item) return;
		await rm(join(imageCacheDir(), item.id), { force: true });
		index.items = index.items.filter((i) => i.id !== id);
		await writeIndex(index);
	});
}

export async function clearImages(): Promise<{ removed: number }> {
	return withIndexLock(async () => {
		const index = await readIndex();
		let removed = 0;
		for (const item of index.items) {
			await rm(join(imageCacheDir(), item.id), { force: true });
			removed += 1;
		}
		await writeIndex({ version: 1, items: [] });
		return { removed };
	});
}

/** 新文件名：时间戳 + 随机串，避免同名覆盖 */
function newId(mimeType: string): string {
	const ext = mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : "png";
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
}

/**
 * models.json 里的 Base URL 常写成服务根地址（例如 http://host:8310），
 * OpenAI 兼容图片接口实际在 /v1/images/...；已带版本段（如 /v1）则不重复追加。
 */
export function imageGenerationBaseUrl(rawBaseUrl: string): string {
	const base = rawBaseUrl.trim().replace(/\/+$/, "");
	if (/\/v\d+(?:[a-z0-9._-]*)?$/i.test(base)) return base;
	return `${base}/v1`;
}

/** 接口可能返回 b64_json，也可能返回一个临时 url；两种都支持 */
async function bytesOf(entry: { b64_json?: string; url?: string }, signal: AbortSignal): Promise<{ data: Buffer; mimeType: string }> {
	if (entry.b64_json) {
		const data = Buffer.from(entry.b64_json, "base64");
		if (data.byteLength > MAX_IMAGE_BYTES) throw new Error("接口返回的图片超过 16MB，已拒绝");
		return { data, mimeType: "image/png" };
	}
	if (entry.url) {
		const response = await fetch(entry.url, { signal });
		if (!response.ok) throw new Error(`下载生成的图片失败：HTTP ${response.status}`);
		const buffer = Buffer.from(await response.arrayBuffer());
		if (buffer.byteLength > MAX_IMAGE_BYTES) throw new Error("接口返回的图片超过 16MB，已拒绝");
		return { data: buffer, mimeType: response.headers.get("content-type") ?? "image/png" };
	}
	throw new Error("接口没有返回图片数据");
}

export interface GenerateInput {
	model?: string;
	prompt: string;
	size?: string;
	quality?: "standard" | "hd";
	count?: number;
	reference?: { dataBase64: string; mimeType: string };
	/** 编辑谱系：首张图片的 rootId 等于自身 id */
	rootId?: string;
	parent?: string;
	/** 发起本次生成的会话 id */
	sessionId?: string;
}

/** 生成图片：结果写入缓存并追加到索引，返回这次的生成记录 */
export async function generateImages(input: GenerateInput, options?: { signal?: AbortSignal }): Promise<GeneratedImage[]> {
	const prompt = input.prompt.trim();
	if (!prompt) throw new Error("提示词不能为空");

	const models = await listImageModels();
	const chosen = input.model ? models.find((m) => m.key === input.model) : models[0];
	if (!chosen) {
		throw new Error("还没有配置图片模型：到「设置 › 自定义端点」里给某个供应商添加图片模型");
	}
	if (input.reference && !chosen.edits) {
		throw new Error(`${chosen.id} 没有开启参考图（图生图），去掉参考图或换一个模型`);
	}

	const providers = await readProviders();
	const config = providers[chosen.provider];
	if (!config?.baseUrl) throw new Error(`供应商 ${chosen.provider} 缺少 Base URL`);
	const key = resolveKey(chosen.provider, config.apiKey);
	if (!key) throw new Error(`供应商 ${chosen.provider} 没有可用的 API Key`);

	const base = imageGenerationBaseUrl(config.baseUrl);
	const endpoint = input.reference ? `${base}/images/edits` : `${base}/images/generations`;
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, GENERATION_TIMEOUT_MS);
	timeout.unref?.();
	const abortFromCaller = () => controller.abort();
	if (options?.signal) {
		if (options.signal.aborted) controller.abort();
		else options.signal.addEventListener("abort", abortFromCaller, { once: true });
	}
	try {
	const count = Math.min(Math.max(input.count ?? 1, 1), 4);
	const requestedSize = input.size?.trim();
	const size = requestedSize ? normalizeImageSize(requestedSize, chosen.sizes) : undefined;
	if (requestedSize && !size) throw new Error("尺寸格式无效，请输入宽 × 高，或留空使用服务商默认尺寸。");

	const response = input.reference
		? await (() => {
			const form = new FormData();
			form.append("model", chosen.id);
			form.append("prompt", prompt);
			form.append("n", String(count));
			if (size) form.append("size", size);
			form.append("image", new Blob([Buffer.from(input.reference!.dataBase64, "base64")], { type: input.reference!.mimeType }), "reference.png");
			return fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: form, signal: controller.signal });
		})()
		: await fetch(endpoint, {
			method: "POST",
			headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
			body: JSON.stringify({ model: chosen.id, prompt, n: count, ...(size ? { size } : {}), ...(input.quality ? { quality: input.quality } : {}) }),
			signal: controller.signal,
		});
	if (!response.ok) throw new Error(`生成失败：HTTP ${response.status} ${await response.text().catch(() => "")}`.trim());
	const entries = ((await response.json()) as { data?: Array<{ b64_json?: string; url?: string }> }).data ?? [];
	if (entries.length === 0) throw new Error("接口没有返回任何图片");

	// 先把图片字节下载完，再短暂持锁写文件与索引，避免本地/远端下载期间阻塞其他任务。
	const downloads: Array<{ data: Buffer; mimeType: string }> = [];
	for (const entry of entries) downloads.push(await bytesOf(entry, controller.signal));
	return withIndexLock(async () => {
		await mkdir(imageCacheDir(), { recursive: true });
		const index = await readIndex();
		const created: GeneratedImage[] = [];
		for (const { data, mimeType } of downloads) {
			const id = newId(mimeType);
			await writeFile(join(imageCacheDir(), id), data);
			const record: GeneratedImage = {
				id,
				prompt,
				model: chosen.key,
				size: size === "auto" || !size ? "服务商默认" : size,
				quality: input.quality ?? "standard",
				bytes: data.byteLength,
				createdAt: Date.now(),
				edited: Boolean(input.reference),
				rootId: input.rootId ?? id,
				...(input.parent ? { parent: input.parent } : {}),
				...(input.sessionId ? { sessionId: input.sessionId } : {}),
			};
			index.items.push(record);
			created.push(record);
		}

		// 超出上限时删最旧的
		index.items.sort((a, b) => a.createdAt - b.createdAt);
		while (index.items.length > MAX_CACHED_IMAGES) {
			const oldest = index.items.shift();
			if (oldest) await rm(join(imageCacheDir(), oldest.id), { force: true });
		}
		await writeIndex(index);
		return created;
	});
	} catch (error) {
		if (options?.signal?.aborted) throw new Error("图片生成已取消");
		if (timedOut) {
			console.warn(`[image-gen] ${chosen.provider}/${chosen.id} 请求超时（${GENERATION_TIMEOUT_MS / 1000}s）：${endpoint}`);
			throw new Error(`图片生成超时（${GENERATION_TIMEOUT_MS / 1000} 秒）：服务商未返回结果，请检查上游状态或稍后重试`);
		}
		throw error;
	} finally {
		clearTimeout(timeout);
		options?.signal?.removeEventListener("abort", abortFromCaller);
	}
}

/** 缓存占用（设置页与图片库底部展示） */
export async function imageCacheStats(): Promise<{ count: number; bytes: number }> {
	const index = await readIndex();
	const files = await readdir(imageCacheDir()).catch(() => [] as string[]);
	const onDisk = new Set(files);
	const items = index.items.filter((i) => onDisk.has(i.id));
	return { count: items.length, bytes: items.reduce((sum, i) => sum + i.bytes, 0) };
}
