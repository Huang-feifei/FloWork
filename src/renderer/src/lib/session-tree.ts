/**
 * 会话树的纯计算：pi 的会话是一棵条目树，回到旧节点继续对话会产生分支。
 * 窄轨（SessionRail）用它把树压平成「一行一个可见节点」的序列：
 * 线性链不缩进，只在分叉点缩进（与 pi 的 /tree 一致）。
 */
import type { SessionTreeNode } from "@shared/protocol";

export interface TreeRow {
	node: SessionTreeNode;
	/** 分叉产生的缩进层级 */
	depth: number;
	/** 该行是某个分叉的子分支起点 */
	branchStart: boolean;
}

/**
 * 把 worker 发来的前序扁平条目列表还原成树（见 worker/adapter.ts 的 toTree）。
 * 父节点不在列表里（例如被裁剪）时按根节点处理。
 */
export function buildTree(flat: readonly SessionTreeNode[]): SessionTreeNode[] {
	const byId = new Map<string, SessionTreeNode>();
	for (const node of flat) byId.set(node.id, { ...node, children: [] });
	const roots: SessionTreeNode[] = [];
	for (const node of flat) {
		const self = byId.get(node.id);
		if (!self) continue;
		const parent = node.parentId ? byId.get(node.parentId) : undefined;
		if (parent) parent.children.push(self);
		else roots.push(self);
	}
	return roots;
}

/** 在树中只显示用户与助手消息，其他条目（工具结果、模型切换等）透明穿过 */
export function isVisible(node: SessionTreeNode): boolean {
	if (node.entryType === "branch_summary" || node.entryType === "compaction") return true;
	return node.entryType === "message" && (node.role === "user" || node.role === "assistant") && node.preview.trim() !== "";
}

/** 把隐藏节点“压平”：返回某节点之下第一层可见的后代 */
export function visibleChildren(node: SessionTreeNode): SessionTreeNode[] {
	const out: SessionTreeNode[] = [];
	// 显式栈展开隐藏节点；长会话链不能递归，否则几千条就会栈溢出。
	const stack: SessionTreeNode[] = [];
	for (let i = node.children.length - 1; i >= 0; i -= 1) {
		const child = node.children[i];
		if (child) stack.push(child);
	}
	while (stack.length > 0) {
		const child = stack.pop();
		if (!child) continue;
		if (isVisible(child)) out.push(child);
		else {
			for (let i = child.children.length - 1; i >= 0; i -= 1) {
				const grandchild = child.children[i];
				if (grandchild) stack.push(grandchild);
			}
		}
	}
	return out;
}

export function flattenTree(roots: SessionTreeNode[]): TreeRow[] {
	const rows: TreeRow[] = [];
	const top: SessionTreeNode[] = [];
	for (const root of roots) {
		if (isVisible(root)) top.push(root);
		else top.push(...visibleChildren(root));
	}
	const frames: Array<{ nodes: SessionTreeNode[]; index: number; depth: number; branching: boolean }> = [];
	if (top.length > 0) frames.push({ nodes: top, index: 0, depth: 0, branching: top.length > 1 });
	while (frames.length > 0) {
		const frame = frames[frames.length - 1];
		if (!frame) break;
		if (frame.index >= frame.nodes.length) {
			frames.pop();
			continue;
		}
		const start = frame.nodes[frame.index++];
		if (!start) continue;
		let node: SessionTreeNode | undefined = start;
		let first = true;
		while (node) {
			rows.push({ node, depth: frame.branching ? frame.depth + 1 : frame.depth, branchStart: frame.branching && first });
			first = false;
			const next = visibleChildren(node);
			if (next.length === 1) {
				node = next[0];
				continue;
			}
			if (next.length > 1) {
				frames.push({ nodes: next, index: 0, depth: frame.branching ? frame.depth + 1 : frame.depth, branching: true });
			}
			node = undefined;
		}
	}
	return rows;
}

/** 当前分支上的所有条目 id（从 leaf 向上） */
export function activePath(roots: SessionTreeNode[], leafId: string | null): Set<string> {
	const parent = new Map<string, string | null>();
	const stack: SessionTreeNode[] = [];
	for (let i = roots.length - 1; i >= 0; i -= 1) {
		const root = roots[i];
		if (root) stack.push(root);
	}
	while (stack.length > 0) {
		const node = stack.pop();
		if (!node) continue;
		parent.set(node.id, node.parentId);
		for (let i = node.children.length - 1; i >= 0; i -= 1) {
			const child = node.children[i];
			if (child) stack.push(child);
		}
	}
	const path = new Set<string>();
	let id = leafId;
	while (id) {
		path.add(id);
		id = parent.get(id) ?? null;
	}
	return path;
}
