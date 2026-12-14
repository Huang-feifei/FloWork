/** 运行态只属于当前应用实例；界面用项目 id + 服务 id 操作，不接受任意系统 PID。 */
export interface ProjectService {
	id: string;
	projectId: string;
	command: string;
	source: "agent" | "user";
	pid: number;
	startedAt: number;
	status: "running" | "stopping" | "exited";
	exitCode: number | null;
}

export interface ProjectServiceMethods {
	"services.list": { params: { projectId: string }; result: ProjectService[] };
	"services.start": { params: { projectId: string; command: string }; result: ProjectService };
	"services.stop": { params: { projectId: string; id: string }; result: null };
	"services.log": { params: { projectId: string; id: string }; result: string };
}
