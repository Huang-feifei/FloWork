import type { BrowserBounds } from "./browser";

/** `.vetd` 元数据与隔离实时预览的接口；源码和编译结果不桥接到应用界面。 */

/** `design.json` 的 canvas 视口 */
export interface DesignViewport {
	x: number;
	y: number;
	zoom: number;
}

/** 画布上的一个画框（`frame.file` 不暴露：这里不加载、不执行 TSX） */
export interface DesignFrame {
	id: string;
	title: string;
	/** 画布坐标与设计尺寸（px） */
	x: number;
	y: number;
	width: number;
	height: number;
	/** 已按短边一半钳制过的圆角（px） */
	radius: number;
	/** `.snapshots` 中该画框最新的快照文件名；没有可用快照时为 null */
	snapshot: string | null;
}

export interface DesignDocument {
	/** 文档没有可用的 canvas 时为 null */
	viewport: DesignViewport | null;
	frames: DesignFrame[];
}

export interface DesignTarget { projectId: string; name: string; frameId: string }
export type CreatedDesign = Omit<DesignTarget, "projectId">;
export const DESIGN_SKILL_NAME = "flowork-ui-design";
export const DESIGN_SKILL_COMMAND = `/skill:${DESIGN_SKILL_NAME}`;
export const DESIGN_CREATE_TOOL = "flowork_design_create";

/** Returns undefined for ordinary text or other slash commands, including similar skill names. */
export function designSkillArgs(message: string): string | undefined {
	if (!message.startsWith(DESIGN_SKILL_COMMAND)) return undefined;
	const rest = message.slice(DESIGN_SKILL_COMMAND.length);
	return !rest || /^\s/.test(rest) ? rest.trim() : undefined;
}

export function createdDesignFromDetails(value: unknown): CreatedDesign | null {
	if (!value || typeof value !== "object") return null;
	const { name, frameId } = value as Record<string, unknown>;
	return typeof name === "string" && name.length <= 255 && name.endsWith(".vetd") && !/[\\/:]/.test(name)
		&& typeof frameId === "string" && frameId.length > 0 && frameId.length <= 128 ? { name, frameId } : null;
}

export interface DesignSystemPreview {
	colors: Record<string, string>;
	radius: Record<string, string>;
}

export interface DesignTemplateSummary {
	id: string;
	name: string;
	description: string;
	category: string;
	vibe: "light" | "dark";
	palette: string[];
	source: string;
	author: string;
	license: string;
	coverDataUrl: string | null;
	demoHtml: string | null;
	preview: DesignSystemPreview;
}

export interface DesignAnnotation {
	id: string;
	frameId: string | null;
	x: number;
	y: number;
	text: string;
	createdAt: number;
	resolved: boolean;
}

export interface DesignVersionSummary {
	id: string;
	label: string;
	createdAt: number;
	fileCount: number;
}

export interface DesignSystemState {
	templateId: string | null;
	backupAvailable: boolean;
	frameCount: number;
}

/** 设计文档操作；预览由独立的桌面视图托管。 */
export interface DesignMethods {
	/** 列出项目根目录下第一层的真实 `.vetd` 目录名 */
	"design.list": { params: { projectId: string }; result: string[] };
	"design.read": { params: { projectId: string; name: string }; result: DesignDocument };
	/** 读取快照图片（有界、仅 .snapshots 内的普通文件，且必须是 PNG/JPEG 位图），返回内联 data URL */
	"design.thumbnail": { params: { projectId: string; name: string; snapshot: string }; result: { dataUrl: string } };
	"design.templates": { params: undefined; result: DesignTemplateSummary[] };
	"design.create": { params: { projectId: string; name: string; templateId?: string }; result: CreatedDesign };
	"design.system": { params: { projectId: string; name: string }; result: DesignSystemState };
	"design.applyTemplate": { params: { projectId: string; name: string; templateId: string }; result: { mode: "direct" | "restyle"; frameCount: number; prompt?: string } & DesignSystemState };
	"design.restoreBackup": { params: { projectId: string; name: string }; result: DesignSystemState };
	"design.versions.list": { params: { projectId: string; name: string }; result: DesignVersionSummary[] };
	"design.versions.save": { params: { projectId: string; name: string; label?: string }; result: { versions: DesignVersionSummary[]; saved: DesignVersionSummary } };
	"design.versions.restore": { params: { projectId: string; name: string; id: string }; result: { versions: DesignVersionSummary[]; safetyVersionId: string | null } };
	"design.export": { params: { projectId: string; name: string }; result: { filename: string; bytes: number; dataBase64: string } };
	"design.annotations.list": { params: { projectId: string; name: string }; result: DesignAnnotation[] };
	"design.annotations.add": { params: { projectId: string; name: string; input: { frameId?: string | null; x?: number; y?: number; text: string } }; result: DesignAnnotation[] };
	"design.annotations.update": { params: { projectId: string; name: string; id: string; patch: { text?: string; resolved?: boolean } }; result: DesignAnnotation[] };
	"design.annotations.remove": { params: { projectId: string; name: string; id: string }; result: DesignAnnotation[] };
	"design.import": { params: { projectId: string; name: string; dataBase64: string }; result: CreatedDesign };
	"design.target": { params: DesignTarget; result: { file: string; title: string } };
}

export interface DesignPreviewViewport {
	width: number;
	height: number;
}

export interface DesignPreviewNavigation {
	owner: string;
	/** HashRouter 当前路由路径（不含查询串与界面外地址） */
	path: string;
	canGoBack: boolean;
	canGoForward: boolean;
}

export type DesignNavigateAction = "back" | "forward" | "home" | "reload";

export type DesignPreviewCommand =
	| { type: "open"; owner: string; target: DesignTarget }
	| { type: "close" | "refresh" | "cancel-pick"; owner: string }
	| { type: "bounds"; owner: string; bounds: BrowserBounds | null }
	| { type: "occlusion"; blocked: boolean }
	| { type: "interact"; owner: string; enabled: boolean }
	| { type: "viewport"; owner: string; viewport: DesignPreviewViewport | null }
	| { type: "navigate"; owner: string; action: DesignNavigateAction };

export type DesignPreviewState =
	| { owner: string; phase: "authorizing" | "building" | "ready" }
	| { owner: string; phase: "error" | "denied"; message: string };

export interface DesignPreviewImage {
	type: "image";
	mimeType: "image/png" | "image/jpeg";
	data: string;
}

export interface DesignElementHint {
	tag: string;
	id?: string;
	label?: string;
}

export interface DesignElementPick {
	element: DesignElementHint;
	image: DesignPreviewImage;
}

export interface DesignPreviewPdf { dataBase64: string; bytes: number }

export interface DesignPreviewBridge {
	command(command: DesignPreviewCommand): Promise<void>;
	capture(owner: string): Promise<DesignPreviewImage>;
	exportPdf(owner: string): Promise<DesignPreviewPdf>;
	pickElement(owner: string): Promise<DesignElementPick | null>;
	onState(listener: (state: DesignPreviewState) => void): () => void;
	onNavigation(listener: (navigation: DesignPreviewNavigation) => void): () => void;
}

export const DESIGN_PREVIEW_CHANNELS = {
	command: "flowork:design:preview", state: "flowork:design:preview-state",
	navigation: "flowork:design:preview-navigation",
	capture: "flowork:design:capture", exportPdf: "flowork:design:export-pdf", pickElement: "flowork:design:pick-element",
} as const;
