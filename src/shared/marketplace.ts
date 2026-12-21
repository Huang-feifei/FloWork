/** 能力市场：精选技能 / 提示模板的目录、来源、安装状态与作用域。 */
import type { ResourceKind } from "./protocol";

export type MarketplaceKind = Extract<ResourceKind, "skill" | "prompt">;

export interface MarketplaceCategory {
	id: string;
	label: string;
}

export interface MarketplaceSourceInfo {
	id: string;
	name: string;
	url?: string;
	builtIn: boolean;
	entryCount: number;
	updatedAt?: number;
	error?: string;
}

export interface MarketplaceInstallInfo {
	scope: "user" | "project";
	version: string;
	path: string;
	updateAvailable: boolean;
}

export interface MarketplaceEntry {
	id: string;
	kind: MarketplaceKind;
	name: string;
	category: string;
	description: string;
	version: string;
	author: string;
	license: string;
	tags: string[];
	sourceId: string;
	sourceName: string;
	official: boolean;
	installs: MarketplaceInstallInfo[];
}

export interface MarketplaceCatalogResult {
	entries: MarketplaceEntry[];
	categories: MarketplaceCategory[];
	sources: MarketplaceSourceInfo[];
	/** 当前项目是否已信任，决定能否安装到项目级 .pi */
	projectTrusted: boolean;
}

/** 远程目录 JSON 的格式版本；见 README「能力市场」的示例。 */
export const MARKETPLACE_REMOTE_VERSION = 1;

export const MARKETPLACE_CATEGORIES: MarketplaceCategory[] = [
	{ id: "review", label: "代码审查" },
	{ id: "quality", label: "测试与质量" },
	{ id: "security", label: "安全审计" },
	{ id: "workflow", label: "工作流" },
	{ id: "docs", label: "文档协作" },
];
