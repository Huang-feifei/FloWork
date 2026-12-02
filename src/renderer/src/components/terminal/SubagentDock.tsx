import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useApp } from "../../store";
import { Icon } from "../Icon";
import { getSubagentDetails, getSubagentStatus, SUBAGENT_STATUS, SubagentNestedTree } from "./SubagentNestedTree";

/** 输入区保留本轮各批子任务，包括已结束的任务；下一轮开始时重置。 */
export const SubagentDock = memo(function SubagentDock() {
	const ids = useApp((s) => s.subagentCallIds);
	const runs = useApp(useShallow((s) => s.subagentCallIds.map((id) => s.toolRuns[id])));
	const isRunning = useApp((s) => s.isRunning);
	const [selectedId, setSelectedId] = useState<string>();
	const root = useRef<HTMLDivElement>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const panelId = useId();
	const batches = ids.flatMap((callId, index) => {
		const run = runs[index];
		if (!run) return [];
		const partial = (run.partialResult as { details?: unknown } | undefined)?.details;
		const details = getSubagentDetails(run.result?.details) ?? getSubagentDetails(partial);
		return [{ callId, live: isRunning && run.status === "running", details }];
	});
	const chips = batches.flatMap(({ details, live, callId }) => {
		if (!details) return [];
		return details.results.map((result, taskIndex) => ({
			id: `${callId}:${result.taskId ?? taskIndex}`, callId, result, taskIndex, details, live,
			status: getSubagentStatus(result, live),
		}));
	});
	const preparing = batches.some((batch) => batch.live && !batch.details?.results.length);
	const selected = chips.find((chip) => chip.id === selectedId);
	const open = !!selected;

	const close = useCallback((restoreFocus = false) => {
		setSelectedId(undefined);
		if (restoreFocus && trigger.current?.isConnected) trigger.current.focus();
	}, []);

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && !root.current?.contains(event.target)) close();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !(event.target instanceof Node) || !root.current?.contains(event.target)) return;
			// 关闭详情不是中断；不要让本次 Esc 到达会话的全局中断快捷键。
			event.preventDefault();
			event.stopPropagation();
			close(true);
		};
		document.addEventListener("pointerdown", onPointerDown, true);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown, true);
			document.removeEventListener("keydown", onKeyDown, true);
		};
	}, [open, close]);

	if (!chips.length && !preparing) return null;

	return (
		<div ref={root} className="fw-subagent-dock" onBlur={(event) => {
			if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) close();
		}}>
			<div className="fw-subagent-dock-bar" role="group" aria-label="本轮子代理">
				<span className="fw-subagent-dock-label"><Icon name="bot" className="size-4" />子代理</span>
				<div className="fw-subagent-chips">
					{chips.map((chip, index) => {
						const name = `${chips.length > 1 ? `#${index + 1} ` : ""}${chip.result.agent}`;
						const { label, tone } = SUBAGENT_STATUS[chip.status];
						const expanded = selected?.id === chip.id;
						return <button key={chip.id} type="button" className="fw-subagent-chip" aria-expanded={expanded} aria-controls={open ? panelId : undefined}
							title={`${name} · ${label}`} onClick={(event) => {
								trigger.current = event.currentTarget;
								if (expanded) close();
								else setSelectedId(chip.id);
							}}>
							<span className="fw-subagent-chip-name">{name}</span>
							<span className={`fw-subagent-chip-status ${tone}`}><span aria-hidden="true" />{label}</span>
						</button>;
					})}
					{preparing && <span className="fw-subagent-preparing" role="status">等待任务信息…</span>}
				</div>
			</div>
			{selected && <section id={panelId} className="fw-subagent-dock-panel" aria-label="子代理详情">
				<header>
					<h2>子代理详情</h2>
					<button type="button" className="fw-subagent-dock-close" aria-label="关闭子代理详情" onClick={() => close(true)}><Icon name="x" className="size-4" /></button>
				</header>
				<div className="fw-subagent-dock-details">
					<SubagentNestedTree key={selected.details.runId ?? selected.callId} details={selected.details} live={selected.live} taskIndex={selected.taskIndex} />
				</div>
			</section>}
		</div>
	);
});
