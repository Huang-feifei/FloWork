/** 传输队列的 IPC 元数据；本地路径和文件内容不出现在快照里。 */
export type SftpTransferStatus = "queued" | "running" | "cancelling" | "publishing" | "completed" | "failed" | "cancelled";

export interface SftpTransferJob {
	id: string;
	hostId: string;
	direction: "upload" | "download" | "copy";
	/** 上传为目标；下载和复制为源。 */
	remotePath: string;
	/** 仅同主机复制有此字段，表示目标文件的绝对路径。 */
	remoteTargetPath?: string;
	name: string;
	status: SftpTransferStatus;
	bytesTransferred: number;
	bytesTotal: number | null;
	/** 从 1 开始；重试保留 ID 和原始 SSH 配置指纹，但重置进度并增加次数。 */
	attempt: number;
	createdAt: number;
	updatedAt: number;
	error?: string;
	warning?: string;
}

/** Special server.list path: resolve the SFTP session's login directory, not a shell command. */
export const SFTP_HOME_DIRECTORY = ".";

/**
 * 传输入队和每次连接前比较 OpenSSH 有效配置（包括跳板与 known_hosts 配置路径），
 * 启动只使用已校验的连接参数，不再次加载用户配置。SFTP 要求主机密钥已受信任。
 * 探测不携带保存的密码，但依赖本机可信的 OpenSSH 配置（包括 Match exec）。SFTP 不支持 ProxyCommand 或 KnownHostsCommand。
 * 保存的密码仅用于不经过代理且不使用外部认证助手的直连；重试可使用更新后的密码，但不能更改连接目标或配置。
 * 这不是 IP、DNS、网络路由或信任文件内容的快照：仍由 OpenSSH 使用当前信任文件验证主机密钥。
 */
export interface SftpTransferApi {
	list(): Promise<SftpTransferJob[]>;
	pickUpload(hostId: string, remoteDir: string): Promise<SftpTransferJob | null>;
	pickDownload(hostId: string, remotePath: string): Promise<SftpTransferJob | null>;
	cancel(id: string): Promise<SftpTransferJob>;
	retry(id: string): Promise<SftpTransferJob>;
}
