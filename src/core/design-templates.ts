import type { DesignTemplateSummary } from "@shared/design";
import catalog from "./design-template-data.json";

// Only this lazy main-process module imports the pinned data. Renderer/worker never receive the whole catalog.
export function listDesignTemplates(): DesignTemplateSummary[] {
	return catalog.templates.map(({ id, name, description, category, vibe, palette, source, author, license, coverDataUrl, demoHtml, preview }) => ({
		id, name, description, category, vibe: vibe === "dark" ? "dark" : "light", palette: [...palette], source, author, license,
		coverDataUrl: coverDataUrl ?? null, demoHtml: demoHtml ?? null, preview: preview ?? { colors: {}, radius: {} },
	}));
}

function frontmatter(item: (typeof catalog.templates)[number]) {
	return [
		"---",
		`system: ${item.id}`,
		`name: ${JSON.stringify(item.name)}`,
		`source: ${JSON.stringify(item.source)}`,
		`license: ${JSON.stringify(item.license)}`,
		"---",
		"",
	].join("\n");
}

export function designTemplateById(id: unknown) {
	const item = catalog.templates.find(template => template.id === id);
	if (!item) throw new Error("未知的设计模板，请重新选择");
	return item;
}

export function templateDesignMarkdown(item: (typeof catalog.templates)[number]) {
	return `${frontmatter(item)}${item.designMd}`;
}

export function resolveDesignTemplate(id: unknown) {
	const item = designTemplateById(id);
	const attribution = `${item.name}\n${item.author} · ${item.license}\n${item.source}\nRevision: ${catalog.revision}\n\n${item.notice}\n\n${catalog.licenseText}`;
	// Use local semantic utilities rather than executing upstream demos. Serialize labels as string literals, never JSX markup.
	const frameSource = `export const frame = { width: 1440, height: 900, title: "风格起始页" };
const styleName = ${JSON.stringify(item.name)};
const description = ${JSON.stringify(item.description)};
const colors = ${JSON.stringify(item.palette.slice(0, 6))};
export default function StyleStarter() {
	return <main className="min-h-screen bg-surface px-12 py-14 font-sans text-surface-foreground">
		<div className="mx-auto max-w-5xl">
			<header className="flex items-center justify-between border-b border-border pb-5 text-sm"><strong>FloWork Design</strong><span className="text-muted">风格起始页 / 01</span></header>
			<section className="my-16 max-w-3xl"><span className="rounded-full bg-primary px-4 py-1.5 text-sm text-primary-foreground">设计风格</span><h1 className="my-6 text-6xl font-semibold tracking-tight">{styleName}</h1><p className="text-xl leading-relaxed">{description}</p></section>
			<section className="rounded-xl border border-border bg-surface-raised p-7 shadow-sm"><h2 className="mb-5 text-lg font-semibold">主题色板</h2><div className="flex flex-wrap gap-5">{colors.map(color => <div key={color}><div style={{backgroundColor: color}} className="mb-2 h-14 w-24 rounded-md border border-border" /><code>{color}</code></div>)}</div></section>
			<footer className="mt-8 text-sm text-muted">可编辑 frames/home.tsx；设计规范与主题位于 DESIGN.md 和 theme.css。</footer>
		</div>
	</main>;
}
`;
	return { frameSource, designMd: templateDesignMarkdown(item), themeCss: item.themeCss, attribution };
}
