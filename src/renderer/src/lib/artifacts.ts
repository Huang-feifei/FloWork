import type { ChatMessage } from "@shared/protocol";
import { imageMimeType } from "@shared/image";
import { collectSessionFiles, isInsideWorkspace } from "./session-files";

export function isRasterArtifact(path: string): boolean {
	const mime = imageMimeType(path);
	return mime !== null && mime !== "image/svg+xml";
}

export function artifactKind(path: string): string | null {
	if (isRasterArtifact(path)) return "图片";
	if (/\.csv$/i.test(path)) return "CSV";
	if (/\.(md|markdown)$/i.test(path)) return "Markdown";
	return null;
}

/** Treat tool-confirmed new files after the latest user message as this turn's outputs. */
export function collectTurnArtifacts(messages: ChatMessage[], cwd: string | null) {
	const start = messages.findLastIndex(message => message.role === "user");
	if (start < 0 || !cwd) return [];
	return collectSessionFiles(messages.slice(start + 1), cwd).filter(file => file.created && isInsideWorkspace(file.path));
}
