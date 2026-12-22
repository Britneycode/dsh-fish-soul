declare module 'node:sqlite' {
	export class DatabaseSync {
		constructor(path: string, options?: any);
		prepare(sql: string): {
			get(...args: any[]): any;
			all(...args: any[]): any[];
			run(...args: any[]): { changes: number; lastInsertRowid: number | bigint };
		};
		exec(sql: string): void;
		close(): void;
	}
}

declare module 'node:crypto' {
	export function createHash(algorithm: string): any;
	export function randomUUID(): string;
	export function timingSafeEqual(a: any, b: any): boolean;
	export function publicEncrypt(key: any, buffer: any): Buffer;
	export function privateDecrypt(key: any, buffer: any): Buffer;
	export function createPublicKey(key: any): any;
	export function createPrivateKey(key: any): any;
	export const constants: any;
}

declare module 'node:fs' {
	export function existsSync(p: any): boolean;
	export function mkdirSync(p: any, opts?: any): any;
	export function readdirSync(p: any, opts?: any): any[];
	export function readFileSync(p: any, opts?: any): any;
	export function writeFileSync(p: any, data: any, opts?: any): void;
	export function statSync(p: any): any;
	export function lstatSync(p: any): any;
	export function renameSync(oldPath: any, newPath: any): void;
	export function unlinkSync(p: any): void;
	export function realpathSync(p: any, opts?: any): any;
	export function mkdtempSync(prefix: any, opts?: any): string;
	export function rmSync(p: any, opts?: any): void;
	export function copyFileSync(src: any, dest: any, mode?: number): void;
	export function chmodSync(p: any, mode: any): void;
	export function appendFileSync(p: any, data: any, opts?: any): void;
	export const promises: any;
	export const constants: any;
}

declare module 'node:path' {
	export function join(...paths: string[]): string;
	export function resolve(...paths: string[]): string;
	export function dirname(p: string): string;
	export function extname(p: string): string;
	export function basename(p: string, ext?: string): string;
	export function relative(from: string, to: string): string;
	export function isAbsolute(p: string): boolean;
	export function normalize(p: string): string;
	export const sep: string;
}

declare module 'node:os' {
	export function homedir(): string;
	export function tmpdir(): string;
}

declare module 'node:events' {
	export class EventEmitter {
		on(event: any, listener: (...args: any[]) => void): any;
		off(event: any, listener: (...args: any[]) => void): any;
		emit(event: any, ...args: any[]): boolean;
		listenerCount(event: any): number;
	}
}

interface ImportMeta {
	url: string;
	dirname: string;
	filename: string;
}

declare namespace NodeJS {
	type ErrnoException = Error & { code?: string; errno?: number; path?: string; syscall?: string };
	type ProcessEnv = Record<string, string | undefined>;
	type Timeout = any;
}

declare module '@deepseek-ai/schemastery' {
	const mod: any;
	export default mod;
	export const z: any;
}
declare module '@deepseek-ai/dsh-tools' {
	const mod: any;
	export default mod;
	export const defineTool: any;
}
declare module '@deepseek-ai/dsh-llm' {
	const mod: any;
	export default mod;
	export const createUserMessage: any;
}

declare module 'node:module' {
	export function createRequire(url: any): any;
}

declare class Buffer extends Uint8Array {
	// `Buffer.from(arrayBuffer, byteOffset, length)` 是零拷贝视图的常用写法
	// （lib/retrieval.js 的 f32ToBlob 就靠它）。只声明两个参数会让它报 TS2554 —— 
	// 那是声明不全，不是代码错。
	static from(value: any, encodingOrOffset?: any, length?: number): Buffer;
	static alloc(size: number, fill?: any): Buffer;
	static allocUnsafe(size: number): Buffer;
	static isBuffer(obj: any): obj is Buffer;
	static concat(list: readonly any[], totalLength?: number): Buffer;
	static byteLength(value: any, encoding?: string): number;
	copy(target: any, targetStart?: number, sourceStart?: number, sourceEnd?: number): number;
	writeUInt16BE(value: number, offset?: number): number;
	writeBigUInt64BE(value: bigint, offset?: number): number;
	readUInt16BE(offset?: number): number;
	readBigUInt64BE(offset?: number): bigint;
	subarray(begin?: number, end?: number): Buffer;
	toString(encoding?: string): string;
}

declare const process: {
	env: Record<string, string | undefined>;
	cwd(): string;
	platform: string;
	versions: Record<string, string>;
	[key: string]: any;
};

declare function setTimeout(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
declare function clearTimeout(timeoutId: any): void;
declare function setInterval(callback: (...args: any[]) => void, ms?: number, ...args: any[]): any;
declare function clearInterval(intervalId: any): void;

// ── 以下模块此前完全没声明（2026-11-28 补）。它们只影响 checkJs 的噪声，
//    运行时一直正常工作 —— 这些声明是为了「开 checkJs 时错误都是真问题」。
declare module 'node:url' {
	export function fileURLToPath(url: any): string;
	export function pathToFileURL(p: string): any;
	export const URL: any;
	export const URLSearchParams: any;
}

declare module 'node:child_process' {
	export function spawn(cmd: string, args?: readonly string[], opts?: any): any;
	export function execFile(cmd: string, args?: readonly string[], opts?: any, cb?: any): any;
	export function execFileSync(cmd: string, args?: readonly string[], opts?: any): any;
	export function exec(cmd: string, opts?: any, cb?: any): any;
	export function execSync(cmd: string, opts?: any): any;
	export function fork(modulePath: string, args?: readonly string[], opts?: any): any;
}

declare module 'node:net' {
	export function createConnection(...args: any[]): any;
	export function connect(...args: any[]): any;
	export function isIP(input: string): number;
	export function isIPv4(input: string): boolean;
	export function isIPv6(input: string): boolean;
	export class Socket {
		constructor(...args: any[]);
		[key: string]: any;
	}
}

declare module 'node:tls' {
	export function connect(...args: any[]): any;
}

declare module 'node:dns' {
	export const promises: any;
	export function lookup(hostname: string, ...args: any[]): any;
}

declare module 'node:dns/promises' {
	const dns: any;
	export default dns;
	export function lookup(hostname: string, ...args: any[]): any;
	export function resolve4(hostname: string, ...args: any[]): any;
}

declare module 'node:http' {
	export class IncomingMessage {
		[key: string]: any;
	}
	export function createServer(...args: any[]): any;
	export function request(...args: any[]): any;
	export function get(...args: any[]): any;
	export const Agent: any;
	export const globalAgent: any;
}

declare module 'node:https' {
	export function request(...args: any[]): any;
	export function get(...args: any[]): any;
	export const Agent: any;
	export const globalAgent: any;
}

declare module 'node:zlib' {
	export function gzipSync(buf: any, opts?: any): Buffer;
	export function gunzipSync(buf: any, opts?: any): Buffer;
	export function brotliCompressSync(buf: any, opts?: any): Buffer;
	export function brotliDecompressSync(buf: any, opts?: any): Buffer;
}

declare module 'node:stream' {
	export class Readable {
		constructor(...args: any[]);
		[key: string]: any;
	}
	export class Writable {
		constructor(...args: any[]);
		[key: string]: any;
	}
	export class Transform {
		constructor(...args: any[]);
		[key: string]: any;
	}
	export class PassThrough {
		constructor(...args: any[]);
		[key: string]: any;
	}
}

declare module 'node:readline' {
	export function createInterface(...args: any[]): any;
}

declare module 'node:worker_threads' {
	export const isMainThread: boolean;
	export class Worker {
		constructor(...args: any[]);
		[key: string]: any;
	}
	export function parentPort(...args: any[]): any;
}

declare module 'node:perf_hooks' {
	export const performance: any;
}

declare module 'node:assert' {
	const assert: any;
	export default assert;
	export function strict(...args: any[]): any;
}
