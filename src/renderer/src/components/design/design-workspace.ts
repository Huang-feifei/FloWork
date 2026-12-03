import type { DesignTarget } from "@shared/design";
import { api } from "../../api/client";
import { useDesignWorkspace } from "../../lib/design-selection";
import { useApp } from "../../store";

/** Prepare a draft only. The user sends it from their own session and retains normal tool approval. */
export async function adjustDesignWithAi(target: DesignTarget): Promise<void> {
	const { file } = await api.design.target(target.projectId, target.name, target.frameId);
	let state = useApp.getState();
	if (state.activeProjectId !== target.projectId) return;
	if (!state.handleId) {
		if (state.connecting) throw new Error("会话正在启动，请稍后再试。");
		await state.openSessionIn(target.projectId);
		state = useApp.getState();
		if (state.activeProjectId !== target.projectId || !state.handleId) throw new Error("未能打开当前项目的会话。");
	}
	useDesignWorkspace.getState().select(target.projectId, target.name, target.frameId);
	state.openRightPanel("design");
	state.insertIntoPrompt(`请修改设计画框 ${JSON.stringify(file)}（设计目录：${JSON.stringify(target.name)}）。保留可预览的 default React 组件；只使用设计目录内的相对导入和内置 React / React Router，样式可用 Tailwind 或本地 CSS，不要安装依赖。我的调整要求：`);
}
