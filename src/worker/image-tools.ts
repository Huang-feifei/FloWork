/**
 * 会话内置图片生成工具（参考 Vetta image-gen 的 generate_image / edit_image 设计）：
 * - 工具结果只返回图片 id 与元数据，不把 base64 塞进模型上下文；界面工具卡片再懒加载预览；
 * - 图片保存到本机图片库（与「图片生成」工作台共用同一份缓存与索引）；
 * - 生成/编辑失败以明确错误返回，不静默换模型或重试扣费；
 * - 计划模式由 FloWork 审批层自动拒绝，运维 SSH 会话不加载本扩展。
 */
import { readFile, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { generateImages, listImageModels, listImages, readImage } from "../core/image-gen";
import type { GeneratedImage, ImageModelInfo } from "@shared/protocol";

const GENERATE_DESCRIPTION =
	"Generate a new image whenever the user asks to create, draw, illustrate, design, render, or produce an image, illustration, game asset, character art, item art, sticker, icon, or transparent-background asset. Trigger this tool when the requested deliverable is an actual newly generated picture or standalone visual asset, including a generated reference image, concept art, game material, transparent image, or similar artwork. This includes brief requests in any language. Call this tool for the actual visual deliverable; do not only describe a prompt in text.\n" +
	"Before calling, translate and expand the user's request into a detailed English image prompt covering the subject, style, lighting, composition, background or transparency, and requested constraints. The tool forwards that prompt as-is and does not optimize it for you. Use `edit_image` only when modifying an existing image.\n" +
	"Do NOT use this tool when the user asks to build or implement a website, web page, application, UI design, UI screen, UI rendering, prototype, HTML/CSS mockup, diagram, chart, or other deterministic software artifact. Implement those with code or the appropriate design tool instead. Do not infer image generation merely because a webpage or UI needs visuals; use this tool only when the user explicitly requests a standalone generated image asset. Every call is billed and cannot be un-billed.";

const EDIT_DESCRIPTION =
	"Edit a specific existing image. Use sourceImageId for a previously generated image from the tool result or local image library, or sourceImagePath for an image file inside the current project, never both. Every call is billed and cannot be un-billed.\n" +
	"Do NOT use for deterministic image work — cropping, resizing, format conversion, compositing or annotating a screenshot; use an image-processing tool or code for those instead.\n" +
	"Only for a generative change to the picture itself, asked for by the user.";

const IMAGE_MIME_MAX_BYTES = 12 * 1024 * 1024;

function sniffImageMime(data: Buffer, name = ""): string {
	if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
	if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
	if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
	if (data.length >= 6 && /^GIF8[79]a$/.test(data.subarray(0, 6).toString("ascii"))) return "image/gif";
	const lower = name.toLowerCase();
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".gif")) return "image/gif";
	throw new Error("参考图格式不受支持，仅支持 PNG、JPG、WebP 或 GIF 图片。");
}

async function resolveImageModel(requested: string | undefined, mode: "generate" | "edit"): Promise<ImageModelInfo> {
	const models = await listImageModels();
	if (models.length === 0) {
		throw new Error("还没有配置图片模型：请到「设置 › 自定义端点」里给某个供应商添加图片模型。");
	}
	const usable = mode === "edit" ? models.filter((model) => model.edits) : models;
	if (usable.length === 0) {
		throw new Error("当前没有开启参考图（图生图）能力的图片模型，无法编辑图片。");
	}
	const raw = requested?.trim();
	if (!raw) {
		const fallback = usable[0];
		if (!fallback) throw new Error("没有可用的图片模型。");
		return fallback;
	}
	const exact = models.find((model) => model.key === raw) ?? models.filter((model) => model.id === raw)[0];
	if (!exact) {
		throw new Error(`找不到图片模型 ${raw}。可用模型：${models.map((model) => model.key).join("、")}`);
	}
	if (mode === "edit" && !exact.edits) {
		throw new Error(`图片模型 ${exact.key} 没有开启参考图（图生图）能力，请换一个支持编辑的模型。`);
	}
	return exact;
}

function imageResultText(created: GeneratedImage[], kind: "generated" | "edited"): string {
	const lines = created.map((image, index) => {
		const suffix = [
			`id=${image.id}`,
			`model=${image.model}`,
			`size=${image.size}`,
			...(image.parent ? [`来源=${image.parent}`] : []),
		].join("，");
		return `${created.length > 1 ? `第 ${index + 1} 张：` : ""}${suffix}`;
	});
	const action = kind === "generated" ? "已生成" : "已编辑生成";
	return `${action} ${created.length} 张图片并保存到本机图片库：\n${lines.join("\n")}\n图片预览卡片显示在会话中；如需继续修改这张图，调用 edit_image 并传入对应 sourceImageId。不要重复调用 generate_image 生成同一张图。`;
}

function sourceReferenceFromPath(cwd: string, rawPath: string): Promise<{ dataBase64: string; mimeType: string }> {
	return (async () => {
		const root = resolve(cwd);
		const target = resolve(root, rawPath);
		if (target !== root && !target.startsWith(`${root}${sep}`)) {
			throw new Error("sourceImagePath 必须是当前项目目录内的图片文件；图片库里的图片请改用 sourceImageId。");
		}
		const info = await stat(target).catch(() => undefined);
		if (!info?.isFile()) throw new Error("找不到 sourceImagePath 指定的图片文件。");
		if (info.size <= 0 || info.size > IMAGE_MIME_MAX_BYTES) throw new Error("参考图必须大于 0 且不超过 12 MB。");
		const data = await readFile(target);
		const mimeType = sniffImageMime(data, target);
		return { dataBase64: data.toString("base64"), mimeType };
	})();
}

export function createImageToolsExtension(): ExtensionFactory {
	return (pi) => {
		// 把可用图片模型清单作为稳定上下文注入，模型才知道可选的 provider/id 与尺寸能力。
		pi.on("context", async (event) => {
			try {
				const models = await listImageModels();
				if (models.length === 0) return;
				const lines = models.slice(0, 40).map((model) => {
					const meta = [
						model.name && model.name !== model.id ? model.name : undefined,
						model.edits ? "支持 edit_image" : undefined,
						model.sizes.length > 0 ? `预设尺寸 ${model.sizes.join(" / ")}` : undefined,
						typeof model.price === "number" ? `参考价 ¥${model.price}/张` : undefined,
					].filter(Boolean).join("，");
					return `- ${model.key}${meta ? `（${meta}）` : ""}`;
				});
				const text = `[FloWork 图片生成] 可用图片模型（generate_image / edit_image 的 model 参数可填 provider/id，不填使用第一个）：\n${lines.join("\n")}\n仅在用户明确要求生成或编辑图片时使用这两个工具；每张都会调用图片服务并可能计费；图片结果只返回图片 id，并自动保存到本机图片库。`;
				return {
					messages: [
						{ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 0 },
						...event.messages,
					],
				};
			} catch {
				return;
			}
		});

		pi.registerTool({
			name: "generate_image",
			label: "生成图片",
			description: GENERATE_DESCRIPTION,
			exposure: "model-only",
			executionMode: "sequential",
			parameters: Type.Object({
				description: Type.Optional(Type.String({ description: "Short description of this tool call." })),
				prompt: Type.String({
					minLength: 1,
					maxLength: 8000,
					description: "Detailed English image prompt including subject, style, lighting, composition, and requested constraints. Write it in English even when the user speaks Chinese.",
				}),
				size: Type.Optional(Type.String({
					maxLength: 64,
					description: "Output dimensions as WIDTHxHEIGHT (for example 1024x1024, 1024x1536, 1536x1024). Choose a size matching the requested aspect ratio; omit to use the model default.",
				})),
				model: Type.Optional(Type.String({
					maxLength: 200,
					description: "Optional image model selection id (provider/id) from the available image models list. Omit to use the configured default model.",
				})),
			}),
			async execute(_id, params, signal, _update, ctx) {
				signal?.throwIfAborted();
				const prompt = params.prompt.trim();
				if (!prompt) throw new Error("提示词不能为空。");
				const model = await resolveImageModel(params.model, "generate");
				signal?.throwIfAborted();
				const created = await generateImages(
					{
						model: model.key,
						prompt,
						size: params.size?.trim() || undefined,
						count: 1,
						sessionId: ctx.sessionManager.getSessionId(),
					},
					{ signal },
				);
				return {
					content: [{ type: "text", text: imageResultText(created, "generated") }],
					details: { images: created, imageModel: model.key },
				};
			},
		});

		pi.registerTool({
			name: "edit_image",
			label: "编辑图片",
			description: EDIT_DESCRIPTION,
			exposure: "model-only",
			executionMode: "sequential",
			parameters: Type.Object({
				description: Type.Optional(Type.String({ description: "Short description of this tool call." })),
				prompt: Type.String({
					minLength: 1,
					maxLength: 8000,
					description: "Clear English instruction describing only the requested changes to the source image; include what must stay unchanged.",
				}),
				sourceImageId: Type.Optional(Type.String({
					maxLength: 200,
					description: "Generated image id from an earlier generate_image/edit_image result or the local image library.",
				})),
				sourceImagePath: Type.Optional(Type.String({
					maxLength: 1000,
					description: "Path to an image file inside the current project. Use this instead of sourceImageId for uploaded or local files.",
				})),
				size: Type.Optional(Type.String({
					maxLength: 64,
					description: "Output dimensions as WIDTHxHEIGHT; omit to use the model default.",
				})),
				model: Type.Optional(Type.String({
					maxLength: 200,
					description: "Optional image model selection id (provider/id) supporting image editing; omit to use the default editing-capable model.",
				})),
			}),
			async execute(_id, params, signal, _update, ctx) {
				signal?.throwIfAborted();
				const prompt = params.prompt.trim();
				if (!prompt) throw new Error("编辑提示词不能为空。");
				const sourceId = params.sourceImageId?.trim();
				const sourcePath = params.sourceImagePath?.trim();
				if (!sourceId && !sourcePath) throw new Error("请提供 sourceImageId（图片库/生成结果 id）或 sourceImagePath（项目内图片路径）之一。");
				if (sourceId && sourcePath) throw new Error("sourceImageId 与 sourceImagePath 只能提供一个，不能同时提供。");

				const model = await resolveImageModel(params.model, "edit");
				let reference: { dataBase64: string; mimeType: string };
				let rootId: string | undefined;
				let parent: string | undefined;
				if (sourceId) {
					const record = (await listImages()).find((item) => item.id === sourceId);
					if (!record) throw new Error(`图片库里找不到图片 id：${sourceId}`);
					const file = await readImage(sourceId);
					reference = { dataBase64: file.dataBase64, mimeType: file.mimeType };
					rootId = record.rootId ?? record.id;
					parent = sourceId;
				} else {
					reference = await sourceReferenceFromPath(ctx.cwd, sourcePath!);
				}
				signal?.throwIfAborted();
				const created = await generateImages(
					{
						model: model.key,
						prompt,
						size: params.size?.trim() || undefined,
						count: 1,
						reference,
						...(rootId ? { rootId } : {}),
						...(parent ? { parent } : {}),
						sessionId: ctx.sessionManager.getSessionId(),
					},
					{ signal },
				);
				return {
					content: [{ type: "text", text: imageResultText(created, "edited") }],
					details: { images: created, imageModel: model.key, sourceImageId: sourceId ?? null },
				};
			},
		});
	};
}
