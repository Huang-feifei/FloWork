import { join } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DESIGN_CREATE_TOOL, DESIGN_SKILL_NAME } from "@shared/design";
import { createDesignDocument } from "../core/design-documents";

/** Source and the built worker both live two levels below the app root. */
export const DESIGN_SKILL_FILE = join(import.meta.dirname, "../../resources/skills", DESIGN_SKILL_NAME, "SKILL.md");

export function createDesignSkillExtension(): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: DESIGN_CREATE_TOOL,
			label: "创建 FloWork 设计",
			description: "仅在用户要求新建 UI 设计时，在当前本地项目根目录创建一个带清单和首页的 .vetd 目录。禁止覆盖同名设计。仍遵循工具审批；不能在计划模式中创建。",
			exposure: "model-only",
			executionMode: "sequential",
			parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 120, description: "短设计名称，可省略 .vetd 后缀；不能填写路径" }) }),
			async execute(_id, input, signal, _update, context) {
				signal?.throwIfAborted();
				const design = await createDesignDocument(context.cwd, input.name);
				return {
					content: [{ type: "text", text: `已创建设计 ${JSON.stringify(design.name)}。清单：${JSON.stringify(`${design.name}/design.json`)}；默认画框：${JSON.stringify(`${design.name}/frames/home.tsx`)}（ID: ${design.frameId}）。请编辑画框交付实际界面。` }],
					details: design,
				};
			},
		});
	};
}
