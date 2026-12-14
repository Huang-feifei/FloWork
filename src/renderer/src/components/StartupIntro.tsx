import { useState } from "react";
import "./startup-intro.css";

/** 随应用根节点挂载一次，不绑定页面、会话或后端连接状态。 */
export function StartupIntro() {
	const [visible, setVisible] = useState(() => document.documentElement.dataset.motion !== "reduced"
		&& !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
	if (!visible) return null;
	return (
		<div className="fw-startup-intro" aria-hidden="true" onAnimationEnd={(event) => {
			if (event.target === event.currentTarget) setVisible(false);
		}}>
			<div className="fw-startup-signature">
				<span className="fw-brand-mark fw-startup-mark">✻</span>
				<span>FloWork</span>
			</div>
		</div>
	);
}
