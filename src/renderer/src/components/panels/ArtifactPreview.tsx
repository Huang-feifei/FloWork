import { useEffect, useMemo, useState } from "react";
import { api, errorText } from "../../api/client";
import { parseCsvPreview } from "../../lib/csv-preview";

export function RasterArtifactPreview({ cwd, path, revision }: { cwd: string; path: string; revision: number }) {
	const [result, setResult] = useState<{ url: string } | { error: string } | null>(null);
	const [originalSize, setOriginalSize] = useState(false);
	useEffect(() => {
		let active = true;
		setResult(null);
		void api.readWorkspaceImage(cwd, path).then(
			({ dataUrl }) => { if (active) setResult({ url: dataUrl }); },
			(error) => { if (active) setResult({ error: errorText(error) }); },
		);
		return () => { active = false; };
	}, [cwd, path, revision]);
	if (!result) return <p className="p-4 text-muted" role="status">正在加载图片…</p>;
	if ("error" in result) return <p className="p-4 text-err" role="alert">图片无法预览：{result.error}</p>;
	return <div className="flex h-full min-h-0 flex-col">
		<div className="flex items-center justify-between border-b border-border px-4 py-2 text-xs text-muted">
			<span>图片预览</span>
			<button type="button" className="rounded px-2 py-1 text-primary hover:bg-primary-soft" onClick={() => setOriginalSize(v => !v)}>{originalSize ? "适应窗口" : "原始尺寸"}</button>
		</div>
		<div className={`min-h-0 flex-1 overflow-auto p-4 ${originalSize ? "" : "grid place-items-center"}`}>
			<img className={originalSize ? "max-w-none" : "max-h-full max-w-full min-h-0 object-contain"} src={result.url}
				alt={`图片预览：${path}`} draggable={false} onError={() => setResult({ error: "文件损坏或图片格式不受支持。" })} />
		</div>
	</div>;
}

export function CsvArtifactPreview({ text }: { text: string }) {
	const data = useMemo(() => parseCsvPreview(text), [text]);
	if (!data) return <p className="p-4 text-muted" role="status">CSV 格式不规范，无法显示表格。可切换到「源码」查看原文。</p>;
	if (!data.rows.length) return <p className="p-4 text-muted">这个 CSV 文件没有内容。</p>;
	return <div className="flex h-full min-h-0 flex-col">
		<p className="shrink-0 border-b border-border px-4 py-2 text-xs text-muted">表格预览 · 显示 {data.rows.length} 行 × {data.columnCount} 列{data.limited ? "（最多 200 行、40 列，过长单元格已截断）" : ""}</p>
		<div className="min-h-0 flex-1 overflow-auto" aria-label="CSV 表格滚动区域" tabIndex={0}>
			<table className="w-max min-w-full border-separate border-spacing-0 text-left text-[12.5px]" aria-label="CSV 表格预览">
				<thead className="sticky top-0 bg-term-bar text-muted"><tr><th scope="col" className="border-b border-r border-border px-3 py-2">行</th>
					{Array.from({ length: data.columnCount }, (_, col) => <th key={col} scope="col" className="border-b border-r border-border px-3 py-2">列 {col + 1}</th>)}
				</tr></thead>
				<tbody>{data.rows.map((row, index) => <tr key={index} className="even:bg-panel-2/40">
					<th scope="row" className="border-b border-r border-border px-3 py-1.5 text-right align-top font-normal tabular-nums text-muted">{index + 1}</th>
					{Array.from({ length: data.columnCount }, (_, col) => <td key={col} className="min-w-24 max-w-72 whitespace-pre-wrap break-words border-b border-r border-border px-3 py-1.5 align-top">{row[col] ?? ""}</td>)}
				</tr>)}</tbody>
			</table>
		</div>
	</div>;
}
