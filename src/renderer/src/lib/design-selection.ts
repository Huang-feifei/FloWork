import { create } from "zustand";
import type { CreatedDesign } from "@shared/design";

interface DesignWorkspace {
	selected: Partial<Record<string, CreatedDesign>>;
	live: Partial<Record<string, boolean>>;
	select(projectId: string, name: string, frameId?: string): void;
	enable(projectId: string, name: string, enabled: boolean): void;
}

export const designKey = (projectId: string, name: string) => JSON.stringify([projectId, name]);
export const useDesignWorkspace = create<DesignWorkspace>((set) => ({
	selected: {}, live: {},
	select: (projectId, name, frameId = "") => set(s => ({ selected: { ...s.selected, [projectId]: { name, frameId } } })),
	enable: (projectId, name, enabled) => set(s => ({ live: { ...s.live, [designKey(projectId, name)]: enabled } })),
}));
