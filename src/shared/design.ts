/**
 * 只读 `.vetd` 设计画布的共享类型。
 *
 * 画布内容是只读投影：`design.json`（v1 / vetta-design）里的 canvas 与 frame 坐标，
 * 加上 `.snapshots/` 里已经渲染好的 PNG 快照。TSX 源码永远不进入这条通道。
 */

/** `design.json` 的 canvas 视口 */
export interface DesignViewport {
	x: number;
	y: number;
	zoom: number;
}

/** 画布上的一个画框（`frame.file` 不暴露：这里不加载、不执行 TSX） */
export interface DesignFrame {
	id: string;
	title: string;
	/** 画布坐标与设计尺寸（px） */
	x: number;
	y: number;
	width: number;
	height: number;
	/** 已按短边一半钳制过的圆角（px） */
	radius: number;
	/** `.snapshots` 中该画框最新的快照文件名；没有可用快照时为 null */
	snapshot: string | null;
}

export interface DesignDocument {
	/** 文档没有可用的 canvas 时为 null */
	viewport: DesignViewport | null;
	frames: DesignFrame[];
}

/** 后端接口契约：只看画布与已渲染快照，不写回任何文件。 */
export interface DesignMethods {
	/** 列出项目根目录下第一层的真实 `.vetd` 目录名 */
	"design.list": { params: { projectId: string }; result: string[] };
	"design.read": { params: { projectId: string; name: string }; result: DesignDocument };
	/** 读取快照图片（有界、仅 .snapshots 内的普通文件，且必须是 PNG/JPEG 位图），返回内联 data URL */
	"design.thumbnail": { params: { projectId: string; name: string; snapshot: string }; result: { dataUrl: string } };
}
