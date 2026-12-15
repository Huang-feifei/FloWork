import { useEffect, useRef } from "react";
import type { DesignTemplateSummary } from "@shared/design";

const DEMO_WIDTH = 1280;

/** 设计体系卡的缩略图：色板 UI 占位始终存在，封面与真实 demo 依次叠加。 */
export function DesignTemplatePreview({ template, active }: { template: DesignTemplateSummary; active: boolean }) {
	const boxRef = useRef<HTMLSpanElement>(null);
	const frameRef = useRef<HTMLIFrameElement>(null);
	const colors = template.preview?.colors ?? {};
	const radius = template.preview?.radius ?? {};
	const palette = template.palette ?? [];
	const background = colors.background || palette[0] || "#f5f5f7";
	const foreground = colors.foreground || palette[1] || "#1d1d1f";
	const primary = colors.primary || palette[2] || "#0071e3";
	const primaryForeground = colors.primaryForeground || "#fff";
	const accent = colors.accent || palette[2] || primary;
	const raised = colors.raised || background;
	const muted = colors.muted || foreground;
	const border = colors.border || "color-mix(in srgb, currentColor 18%, transparent)";
	const danger = colors.danger || accent;
	const r = (name: string, fallback: string) => radius[name] || fallback;

	useEffect(() => {
		if (!active || !template.demoHtml) return;
		const box = boxRef.current;
		const frame = frameRef.current;
		if (!box || !frame) return;
		const apply = () => {
			const width = box.clientWidth;
			if (width > 0) frame.style.transform = `scale(${width / DEMO_WIDTH})`;
		};
		apply();
		const observer = new ResizeObserver(apply);
		observer.observe(box);
		return () => observer.disconnect();
	}, [active, template.id, template.demoHtml]);

	return (
		<span
			ref={boxRef}
			className="fw-design-template-preview"
			aria-hidden="true"
			style={{ background, color: foreground, borderColor: border }}
		>
			<span className="fw-design-template-mini" style={{ background, borderColor: border, borderRadius: r("xl", "8px") }}>
				<span className="fw-design-template-mini-bar" style={{ background: raised, borderColor: border }}>
					<i style={{ background: muted }} /><i style={{ background: muted }} />
					<b style={{ background, borderColor: border, borderRadius: r("sm", "3px") }} />
				</span>
				<span className="fw-design-template-mini-body">
					<span className="fw-design-template-mini-side" style={{ background: raised, borderColor: border }}>
						<i style={{ background: primary }} /><i style={{ background: muted }} /><i style={{ background: muted }} />
					</span>
					<span className="fw-design-template-mini-main">
						<span className="fw-design-template-mini-title"><strong>Aa</strong><i style={{ background: primary, color: primaryForeground, borderRadius: r("md", "4px") }} /></span>
						<span className="fw-design-template-mini-cards">
							<i style={{ background: raised, borderColor: border, borderRadius: r("lg", "4px") }}><b style={{ background: accent }} /></i>
							<i style={{ background: raised, borderColor: border, borderRadius: r("lg", "4px") }}><b style={{ background: primary }} /></i>
						</span>
						<span className="fw-design-template-mini-rows">
							<i style={{ background: accent }} /><i style={{ background: primary }} /><i style={{ background: danger }} />
						</span>
					</span>
				</span>
			</span>
			{template.coverDataUrl && (
				<img
					className="fw-design-template-cover"
					src={template.coverDataUrl}
					alt=""
					draggable={false}
					loading="lazy"
					decoding="async"
				/>
			)}
			{active && template.demoHtml && (
				<span className="fw-design-template-demo">
					<iframe
						ref={frameRef}
						title=""
						tabIndex={-1}
						sandbox=""
						srcDoc={template.demoHtml}
						scrolling="no"
						style={{ width: DEMO_WIDTH, height: 960, transformOrigin: "top left" }}
					/>
				</span>
			)}
		</span>
	);
}
