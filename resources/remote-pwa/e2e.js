/* FloWork 远程端到端加密（WebCrypto）：配对信封与 WS 握手 / 帧加密。 */
(function (root) {
	"use strict";
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const PAIR_AAD = encoder.encode("flowork-pair-v1");
	const PAIR_TOKEN_PREFIX = ["flowork-pair", "token", "v1"].join("-") + ":";
	const PAIR_CODE_SALT = encoder.encode("flowork-pair-code-v1");
	const PAIR_CODE_ITERATIONS = 120000;
	const E2E_PREFIX = "flowork-e2e-v1";

	function subtle() {
		return root.crypto && root.crypto.subtle;
	}

	function isAvailable() {
		const api = subtle();
		return !!(api && typeof api.encrypt === "function" && typeof api.digest === "function");
	}

	function bytesToB64(bytes) {
		let binary = "";
		for (let offset = 0; offset < bytes.length; offset += 0x8000) {
			binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 0x8000));
		}
		return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
	}

	function b64ToBytes(value) {
		if (typeof value !== "string") throw new Error("无效的 base64url 数据");
		const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
		const padded = normalized + (normalized.length % 4 ? "=".repeat(4 - (normalized.length % 4)) : "");
		const binary = atob(padded);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	}

	function randomBytes(length) {
		const bytes = new Uint8Array(length);
		root.crypto.getRandomValues(bytes);
		return bytes;
	}

	async function derivePairKey(body) {
		if (!isAvailable()) throw new Error("当前环境不支持加密配对");
		if (body && typeof body.token === "string" && body.token) {
			const digest = await subtle().digest("SHA-256", encoder.encode(PAIR_TOKEN_PREFIX + body.token));
			return subtle().importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
		}
		if (body && typeof body.code === "string" && typeof body.password === "string") {
			const base = await subtle().importKey("raw", encoder.encode(`${body.code}|${body.password}`), "PBKDF2", false, ["deriveKey"]);
			return subtle().deriveKey(
				{ name: "PBKDF2", salt: PAIR_CODE_SALT, iterations: PAIR_CODE_ITERATIONS, hash: "SHA-256" },
				base,
				{ name: "AES-GCM", length: 256 },
				false,
				["encrypt", "decrypt"],
			);
		}
		throw new Error("缺少配对凭据");
	}

	async function encryptPairing(key, payload) {
		const iv = randomBytes(12);
		const cipher = await subtle().encrypt(
			{ name: "AES-GCM", iv, additionalData: PAIR_AAD },
			key,
			encoder.encode(JSON.stringify(payload)),
		);
		const body = new Uint8Array(cipher);
		const combined = new Uint8Array(iv.length + body.length);
		combined.set(iv, 0);
		combined.set(body, iv.length);
		return { enc: "v1", box: bytesToB64(combined) };
	}

	async function decryptPairing(key, box) {
		if (typeof box !== "string" || !box) throw new Error("无效的加密配对响应");
		const raw = b64ToBytes(box);
		if (raw.length < 12 + 16) throw new Error("加密配对响应过短");
		const iv = raw.subarray(0, 12);
		const body = raw.subarray(12);
		const plain = await subtle().decrypt(
			{ name: "AES-GCM", iv, additionalData: PAIR_AAD },
			key,
			body,
		);
		return JSON.parse(decoder.decode(plain));
	}

	async function createHandshake(e2eKey) {
		if (!isAvailable()) throw new Error("当前环境不支持端到端加密");
		const raw = b64ToBytes(e2eKey);
		if (raw.length !== 32) throw new Error("无效的设备加密密钥");
		const hmacKey = await subtle().importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
		const client = bytesToB64(randomBytes(16));
		return { client, hmacKey };
	}

	async function acceptChallenge(handshake, server, proof) {
		if (!handshake || typeof handshake.client !== "string" || !handshake.hmacKey) throw new Error("握手尚未初始化");
		if (typeof server !== "string" || typeof proof !== "string") throw new Error("无效的握手响应");
		const verifyText = `${E2E_PREFIX}|server|${handshake.client}|${server}`;
		let proofBytes;
		try { proofBytes = b64ToBytes(proof); } catch { throw new Error("电脑身份校验失败"); }
		if (proofBytes.length !== 32) throw new Error("电脑身份校验失败");
		const ok = await subtle().verify("HMAC", handshake.hmacKey, proofBytes, encoder.encode(verifyText));
		if (!ok) throw new Error("电脑身份校验失败，可能连接到伪造的中继");
		const signText = async (text) => new Uint8Array(await subtle().sign("HMAC", handshake.hmacKey, encoder.encode(text)));
		const authProof = bytesToB64(await signText(`${E2E_PREFIX}|client|${handshake.client}|${server}`));
		const c2sRaw = await signText(`${E2E_PREFIX}|c2s|${handshake.client}|${server}`);
		const s2cRaw = await signText(`${E2E_PREFIX}|s2c|${handshake.client}|${server}`);
		const sendKey = await subtle().importKey("raw", c2sRaw, { name: "AES-GCM" }, false, ["encrypt"]);
		const recvKey = await subtle().importKey("raw", s2cRaw, { name: "AES-GCM" }, false, ["decrypt"]);
		return { authProof, channel: createChannel(sendKey, recvKey) };
	}

	function createChannel(sendKey, recvKey) {
		let seqOut = 0;
		let seqIn = 0;
		return {
			async seal(message) {
				const seq = ++seqOut;
				const iv = randomBytes(12);
				const cipher = await subtle().encrypt(
					{ name: "AES-GCM", iv, additionalData: encoder.encode(`c2s:${seq}`) },
					sendKey,
					encoder.encode(JSON.stringify(message)),
				);
				const body = new Uint8Array(cipher);
				const data = new Uint8Array(iv.length + body.length);
				data.set(iv, 0);
				data.set(body, iv.length);
				return { type: "e2e", seq, data: bytesToB64(data) };
			},
			async open(frame) {
				if (!frame || typeof frame !== "object" || frame.type !== "e2e" || !Number.isInteger(frame.seq) || typeof frame.data !== "string") {
					throw new Error("无效的加密消息");
				}
				if (frame.seq !== seqIn + 1) throw new Error("加密消息序号不连续");
				const raw = b64ToBytes(frame.data);
				if (raw.length < 12 + 16) throw new Error("加密消息过短");
				const iv = raw.subarray(0, 12);
				const body = raw.subarray(12);
				const plain = await subtle().decrypt(
					{ name: "AES-GCM", iv, additionalData: encoder.encode(`s2c:${frame.seq}`) },
					recvKey,
					body,
				);
				seqIn = frame.seq;
				return JSON.parse(decoder.decode(plain));
			},
		};
	}

	root.FloworkRemoteCrypto = {
		isAvailable, bytesToB64, b64ToBytes, derivePairKey, encryptPairing, decryptPairing,
		createHandshake, acceptChallenge, createChannel,
	};
})(typeof globalThis !== "undefined" ? globalThis : self);
