declare module "qrcode" {
	interface QRCodeOptions { width?: number; margin?: number; errorCorrectionLevel?: "L" | "M" | "Q" | "H"; type?: string; }
	interface QRCodeApi { toDataURL(text: string, options?: QRCodeOptions): Promise<string>; }
	const QRCode: QRCodeApi;
	export default QRCode;
}
