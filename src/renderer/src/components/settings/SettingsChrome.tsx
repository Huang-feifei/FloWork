/** Open Vetta 风格设置分区：标题/说明在卡片外，卡片内是紧凑设置行或表单。 */
import type { ReactNode } from "react";

export function SettingsSection({
	title,
	description,
	action,
	children,
	className = "",
}: {
	title: ReactNode;
	description?: ReactNode;
	action?: ReactNode;
	children: ReactNode;
	className?: string;
}) {
	return (
		<section className={className}>
			<div className="mb-2.5 flex flex-wrap items-start justify-between gap-3">
				<div className="min-w-0 flex-1">
					<h3 className="text-[15px] font-semibold tracking-tight text-fg">{title}</h3>
					{description && <p className="mt-1 max-w-[620px] text-[12px] leading-relaxed text-muted">{description}</p>}
				</div>
				{action}
			</div>
			<div className="overflow-hidden rounded-xl border border-border bg-surface-raised">{children}</div>
		</section>
	);
}

export function SettingsRow({
	title,
	description,
	children,
	border = true,
	className = "",
}: {
	title: ReactNode;
	description?: ReactNode;
	children: ReactNode;
	border?: boolean;
	className?: string;
}) {
	return (
		<div className={`flex flex-wrap items-center justify-between gap-4 px-4 py-3 ${border ? "border-b border-border last:border-b-0" : ""} ${className}`}>
			<div className="min-w-0 flex-1 basis-0">
				<div className="text-[13px] font-medium text-fg">{title}</div>
				{description && <div className="mt-0.5 text-[12px] leading-5 text-muted">{description}</div>}
			</div>
			<div className="max-w-full shrink-0">{children}</div>
		</div>
	);
}
