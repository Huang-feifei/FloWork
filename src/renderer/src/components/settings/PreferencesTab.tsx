import { useEffect, useMemo, useState } from "react";
import { type ModelEntry, type ShellInfo, THINKING_LEVELS } from "@shared/protocol";
import { api, errorText } from "../../api/client";
import { useApp } from "../../store";
import { Button, Field, Input, Select, TextArea, Toggle } from "../ui";
import { SettingsSection } from "./SettingsChrome";
import { isMtimeConflict, parseObject, useConfigFile } from "./useConfigFile";

const BUILTIN_TOOLS = [
	{ id: "read", desc: "读取文件" },
	{ id: "bash", desc: "执行 Shell 命令（Windows 上使用 Git Bash）" },
	{ id: "edit", desc: "精确替换编辑文件" },
	{ id: "write", desc: "写入 / 新建文件" },
	{ id: "grep", desc: "搜索文件内容" },
	{ id: "find", desc: "按名称查找文件" },
	{ id: "ls", desc: "列出目录" },
	{ id: "powershell", desc: "执行 PowerShell 命令（仅 Windows）" },
];
const DEFAULT_TOOLS = ["read", "bash", "edit", "write"];

type Settings = Record<string, unknown>;

function str(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function nested(settings: Settings, key: string): Record<string, unknown> {
	const v = settings[key];
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** 设置值；空字符串 / undefined 表示删除该键，交给 pi 使用默认值 */
function assign(target: Settings, key: string, value: unknown): void {
	if (value === undefined || value === "") delete target[key];
	else target[key] = value;
}

function ShellStatus({ shell, onUse }: { shell: ShellInfo; onUse: (path: string) => void }) {
	const bad = shell.resolved === null || shell.isWsl;
	return (
		<div
			className={`rounded-xl px-3.5 py-2.5 text-[12px] leading-5 ${bad ? "bg-err-soft text-err" : "bg-panel-2 text-fg"}`}
		>
			<div>
				bash 工具当前使用：
				<span className="font-mono">{shell.resolved ?? "（未找到）"}</span>
				{shell.isWsl && <span className="ml-1 text-err">— 这是 WSL 启动器，命令会在 WSL 中执行或直接失败</span>}
				{!bad && shell.resolved === shell.gitBash && !shell.shellPathSetting && <span className="ml-1 text-muted">（自动识别的 Git Bash）</span>}
				{shell.shellPathSetting && <span className="ml-1 text-muted">（来自 shellPath 设置）</span>}
			</div>
			{shell.error && <div className="text-err">{shell.error}</div>}
			{bad && shell.gitBash && (
				<div className="mt-1 flex items-center gap-2">
					<span className="text-muted">检测到 Git Bash：<span className="font-mono">{shell.gitBash}</span></span>
					<Button size="sm" onClick={() => onUse(shell.gitBash as string)}>
						填入 shellPath
					</Button>
				</div>
			)}
			{bad && !shell.gitBash && (
				<div className="mt-1 text-muted">
					未找到 Git Bash。请安装 Git for Windows，或在下方填写 bash.exe 路径；也可以在“工具”中改用 powershell。
				</div>
			)}
		</div>
	);
}

export function PreferencesTab() {
	const { file, error, conflict, reload, save } = useConfigFile("settings");
	const pushNotice = useApp((s) => s.pushNotice);
	const configVersion = useApp((s) => s.configVersion);
	const [draft, setDraft] = useState<Settings | null>(null);
	const [models, setModels] = useState<ModelEntry[]>([]);
	const [saving, setSaving] = useState(false);
	const [shell, setShell] = useState<ShellInfo | null>(null);

	const base = useMemo(() => {
		try {
			return parseObject(file?.text);
		} catch {
			return null;
		}
	}, [file]);

	useEffect(() => {
		if (base) setDraft(structuredClone(base));
	}, [base]);

	useEffect(() => {
		void api
			.service({ type: "get_shell_info" })
			.then(setShell)
			.catch(() => undefined);
	}, [configVersion]);

	useEffect(() => {
		void api
			.service({ type: "list_models", availableOnly: true })
			.then(setModels)
			.catch(() => undefined);
	}, [configVersion]);

	if (error) return <div className="rounded-xl bg-err-soft px-3.5 py-2.5 text-[13px] text-err">{error}</div>;
	if (file && !base)
		return <div className="rounded-xl bg-err-soft px-3.5 py-2.5 text-[13px] text-err">settings.json 解析失败，请在“配置文件”页修复。</div>;
	if (!draft) return <div className="py-10 text-center text-[13.5px] text-muted">读取中…</div>;

	const set = (key: string, value: unknown) =>
		setDraft((prev) => {
			const next = { ...(prev ?? {}) };
			assign(next, key, value);
			return next;
		});
	const setNested = (key: string, sub: string, value: unknown) =>
		setDraft((prev) => {
			const next = { ...(prev ?? {}) };
			const obj = { ...nested(next, key) };
			assign(obj, sub, value);
			assign(next, key, Object.keys(obj).length > 0 ? obj : undefined);
			return next;
		});
	const setFloworkCompaction = (key: string, value: unknown) =>
		setDraft((prev) => {
			const next = { ...(prev ?? {}) };
			const flowork = { ...nested(next, "flowork") };
			const compaction = { ...nested(flowork, "compaction") };
			assign(compaction, key, value);
			assign(flowork, "compaction", Object.keys(compaction).length > 0 ? compaction : undefined);
			assign(next, "flowork", Object.keys(flowork).length > 0 ? flowork : undefined);
			return next;
		});

	const compactionRatioRaw = nested(nested(draft, "flowork"), "compaction").triggerRatio;
	const compactionRatio = typeof compactionRatioRaw === "number" && Number.isFinite(compactionRatioRaw) ? compactionRatioRaw : 0.85;
	const compactionEnabled = nested(draft, "compaction").enabled !== false;
	const defaultModelKey = draft.defaultProvider && draft.defaultModel ? `${str(draft.defaultProvider)}/${str(draft.defaultModel)}` : "";
	const tools = Array.isArray(draft.defaultTools) ? (draft.defaultTools as string[]) : undefined;
	const toolsAreModifiers = tools?.some((t) => t.startsWith("+") || t.startsWith("-")) ?? false;
	const effectiveTools = tools && !toolsAreModifiers ? tools : DEFAULT_TOOLS;
	const skills = Array.isArray(draft.skills) ? (draft.skills as string[]) : [];
	const dirty = JSON.stringify(draft) !== JSON.stringify(base);

	const onSave = async (force = false) => {
		setSaving(true);
		try {
			await save(`${JSON.stringify(draft, null, 2)}\n`, { force });
			pushNotice("info", "设置已保存，已通知打开的会话重新加载");
		} catch (e) {
			// 冲突交给下面的内联提示处理（draft 保留，让用户选保留哪一份）；其余错误沿用通知
			if (!isMtimeConflict(e)) pushNotice("error", errorText(e));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="space-y-5">
			<SettingsSection title="模型" description="新会话默认使用的模型与思考等级；只列出凭据可用的模型。">
				<div className="grid grid-cols-2 gap-4 p-4">
					<Field label="新会话默认模型" hint="只列出凭据可用的模型；留空由 pi 自动选择">
						<Select
							value={defaultModelKey}
							onChange={(e) => {
								const m = models.find((x) => `${x.provider}/${x.id}` === e.target.value);
								setDraft((prev) => {
									const next = { ...(prev ?? {}) };
									assign(next, "defaultProvider", m?.provider);
									assign(next, "defaultModel", m?.id);
									return next;
								});
							}}
						>
							<option value="">（自动）</option>
							{defaultModelKey && !models.some((m) => `${m.provider}/${m.id}` === defaultModelKey) && (
								<option value={defaultModelKey}>{defaultModelKey}（当前不可用）</option>
							)}
							{models.map((m) => (
								<option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>
									{m.provider} / {m.name}
								</option>
							))}
						</Select>
					</Field>
					<Field label="默认思考等级" hint="超出模型支持范围时 pi 会自动收敛">
						<Select value={str(draft.defaultThinkingLevel)} onChange={(e) => set("defaultThinkingLevel", e.target.value)}>
							<option value="">（默认）</option>
							{THINKING_LEVELS.map((l) => (
								<option key={l} value={l}>
									{l}
								</option>
							))}
						</Select>
					</Field>
				</div>
			</SettingsSection>

			<SettingsSection title="工具" description="默认启用 read / bash / edit / write；修改对新会话生效。">
				{toolsAreModifiers ? (
					<div className="p-4 text-[12px] leading-relaxed text-warn">
						defaultTools 使用了 +/- 增减语法（{tools?.join(", ")}），请在“配置文件”页编辑。
					</div>
				) : (
					<div className="grid grid-cols-2 gap-x-6 gap-y-3 p-4">
						{BUILTIN_TOOLS.map((t) => (
							<div key={t.id} className="flex items-center gap-2.5 text-[12.5px]">
								<Toggle
									on={effectiveTools.includes(t.id)}
									onChange={(next) => {
										const list = next ? [...effectiveTools, t.id] : effectiveTools.filter((x) => x !== t.id);
										const same = list.length === DEFAULT_TOOLS.length && DEFAULT_TOOLS.every((x) => list.includes(x));
										set("defaultTools", same ? undefined : list);
									}}
								/>
								<span className="font-mono text-[12px]">{t.id}</span>
								<span className="text-[11.5px] text-muted">{t.desc}</span>
							</div>
						))}
					</div>
				)}
			</SettingsSection>

			<SettingsSection title="Shell 与网络" description="终端 Shell、命令前缀、代理与项目配置加载策略。">
				<div className="space-y-4 p-4">
					{shell && <ShellStatus shell={shell} onUse={(path) => set("shellPath", path)} />}
					<div className="grid grid-cols-2 gap-4">
						<Field label="Bash 路径（shellPath）" hint="留空时自动使用识别到的 Git Bash；Windows 上请勿使用 WSL 的 bash.exe">
							<Input value={str(draft.shellPath)} onChange={(e) => set("shellPath", e.target.value)} placeholder="C:\Program Files\Git\bin\bash.exe" />
						</Field>
						<Field label="命令前缀（shellCommandPrefix）" hint="拼接在每条 bash 命令前，例如加载别名">
							<Input value={str(draft.shellCommandPrefix)} onChange={(e) => set("shellCommandPrefix", e.target.value)} />
						</Field>
						<Field label="HTTP 代理（httpProxy）" hint="作为 HTTP_PROXY / HTTPS_PROXY 用于 pi 发出的请求">
							<Input value={str(draft.httpProxy)} onChange={(e) => set("httpProxy", e.target.value)} placeholder="http://127.0.0.1:7890" />
						</Field>
						<Field label="项目信任（defaultProjectTrust）" hint="是否加载项目 .pi/ 目录中的扩展、技能等；桌面版暂无交互式信任提示">
							<Select value={str(draft.defaultProjectTrust)} onChange={(e) => set("defaultProjectTrust", e.target.value)}>
								<option value="">（默认：ask，非交互模式下等同于不加载）</option>
								<option value="always">always：总是加载</option>
								<option value="ask">ask</option>
								<option value="never">never：从不加载</option>
							</Select>
						</Field>
					</div>
				</div>
			</SettingsSection>

			<SettingsSection title="会话行为" description="插话与排队模式、自动压缩、失败重试和技能命令注册。">
				<div className="space-y-4 p-4">
					<div className="grid grid-cols-2 gap-4">
						<Field label="运行中插话（steeringMode）">
							<Select value={str(draft.steeringMode)} onChange={(e) => set("steeringMode", e.target.value)}>
								<option value="">（默认：one-at-a-time）</option>
								<option value="one-at-a-time">one-at-a-time：逐条送达</option>
								<option value="all">all：一次全部送达</option>
							</Select>
						</Field>
						<Field label="排队消息（followUpMode）">
							<Select value={str(draft.followUpMode)} onChange={(e) => set("followUpMode", e.target.value)}>
								<option value="">（默认：one-at-a-time）</option>
								<option value="one-at-a-time">one-at-a-time</option>
								<option value="all">all</option>
							</Select>
						</Field>
					</div>
					<div className="flex flex-wrap gap-6 border-t border-border pt-4 text-[12.5px]">
						<div className="flex items-center gap-2.5">
							<Toggle
								on={compactionEnabled}
								onChange={(next) => setNested("compaction", "enabled", next ? undefined : false)}
							/>
							自动压缩上下文
						</div>
						<div className="flex items-center gap-2.5">
							<Toggle
								on={nested(draft, "retry").enabled !== false}
								onChange={(next) => setNested("retry", "enabled", next ? undefined : false)}
							/>
							请求失败自动重试
						</div>
						<div className="flex items-center gap-2.5">
							<Toggle
								on={draft.enableSkillCommands !== false}
								onChange={(next) => set("enableSkillCommands", next ? undefined : false)}
							/>
							技能注册为 /skill:名称 命令
						</div>
					</div>
					<div className="grid grid-cols-2 gap-4 border-t border-border pt-4">
						<Field
							label="自动压缩阈值"
							hint="按模型可用预算（窗口 − 输出上限 − 16k）的比例计算；运行中只做瞬时旧输出精简，达到安全硬上限才会阻塞摘要。"
						>
							<Select
								disabled={!compactionEnabled}
								value={String(compactionRatio)}
								onChange={(e) => setFloworkCompaction("triggerRatio", Number(e.target.value))}
							>
								<option value="0.7">较早压缩（70%）</option>
								<option value="0.85">均衡（85%，默认）</option>
								<option value="0.95">较晚压缩（95%）</option>
							</Select>
						</Field>
					</div>
				</div>
			</SettingsSection>

			<SettingsSection title="资源路径" description="配置目录下的 skills/、~/.agents/skills/ 与项目内 .agents/skills/ 会自动发现，这里只需填写额外位置。">
				<div className="p-4">
					<Field label="额外的 Skills 目录（每行一个）">
						<TextArea
							rows={3}
							value={skills.join("\n")}
							onChange={(e) => {
								const list = e.target.value.split("\n").map((s) => s.trim()).filter(Boolean);
								set("skills", list.length > 0 ? list : undefined);
							}}
						/>
					</Field>
				</div>
			</SettingsSection>

			{conflict && (
				<div className="rounded-xl border border-warn/20 bg-warn-soft px-4 py-3 text-[12px] leading-5 text-warn">
					<div>settings.json 在你打开之后被其他程序改过；直接保存会被拒绝，以免覆盖对方的改动。你改的内容还在这里。</div>
					<div className="mt-1.5 flex flex-wrap gap-2">
						<Button size="sm" disabled={saving} onClick={() => void reload()}>
							重新加载磁盘版本（放弃我的修改）
						</Button>
						<Button size="sm" variant="primary" disabled={saving} onClick={() => void onSave(true)}>
							用我的内容覆盖磁盘版本（丢弃对方的改动）
						</Button>
					</div>
				</div>
			)}
			<div className="sticky bottom-0 flex items-center justify-end gap-3 border-t border-border bg-bg py-3">
				{dirty && <span className="rounded-full bg-warn-soft px-2.5 py-0.5 text-[11.5px] font-medium text-warn">有未保存的修改</span>}
				<Button disabled={!dirty} onClick={() => base && setDraft(structuredClone(base))}>
					撤销修改
				</Button>
				<Button variant="primary" disabled={!dirty || saving} onClick={() => void onSave()}>
					{saving ? "保存中…" : "保存到 settings.json"}
				</Button>
			</div>
		</div>
	);
}
