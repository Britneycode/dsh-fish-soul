/**
 * wav.js —— TTS 返回的 WAV 头部修复与尾部静音补齐。
 *
 * 两个真机坑（阿里云 qwen-tts 返回的流式 WAV）：
 *  1. RIFF/data 的尺寸字段是占位值（0x7FFFFFFF）。照原样落盘/转发时，下游解析器按错误长度读；
 *  2. TTS 尾部静音常常只有 10~67ms，而 QQ 侧语音时长按整秒收尾（Math.round）。小数部分
 *     ≥ 0.5 时会把结尾一两个字切掉。补静音到下一个整秒，floor / round 都切不到有声内容。
 */

function chunkId(buffer, offset) {
	return buffer.subarray(offset, offset + 4).toString('latin1');
}

/** 解析并校验 PCM WAV；结构不对就抛错（空壳 / fmt 全零 / 没有音频帧不能当语音发出去）。 */
function parseWav(buffer) {
	if (buffer.length < 44 || chunkId(buffer, 0) !== 'RIFF' || chunkId(buffer, 8) !== 'WAVE') {
		throw new Error(`不是合法的 wav（${buffer.length} 字节）`);
	}
	let fmt = null;
	let data = null;
	let offset = 12;
	while (offset + 8 <= buffer.length) {
		const id = chunkId(buffer, offset);
		const size = buffer.readUInt32LE(offset + 4);
		const body = offset + 8;
		if (id === 'fmt ' && size >= 16 && body + 16 <= buffer.length) {
			fmt = {
				audioFormat: buffer.readUInt16LE(body),
				channels: buffer.readUInt16LE(body + 2),
				sampleRate: buffer.readUInt32LE(body + 4),
				bitsPerSample: buffer.readUInt16LE(body + 14)
			};
		} else if (id === 'data') {
			// 声明长度大于实际字节时按实际算：占位头（0x7FFFFFFF）走的正是这条路。
			data = { offset: body, length: Math.min(size, buffer.length - body) };
			break;
		}
		offset = body + size + (size % 2);
	}
	if (fmt === null) throw new Error(`wav 缺少有效的 fmt 块（${buffer.length} 字节）`);
	if (fmt.channels === 0 || fmt.sampleRate === 0 || fmt.bitsPerSample === 0) {
		throw new Error(`wav 的 fmt 块参数为 0（${buffer.length} 字节）`);
	}
	if (data === null) throw new Error(`wav 缺少 data 块（${buffer.length} 字节）`);
	const frame = fmt.channels * (fmt.bitsPerSample / 8);
	if (data.length < frame) throw new Error(`wav 的 data 块没有音频帧（${buffer.length} 字节）`);
	return { ...fmt, dataOffset: data.offset, dataLength: data.length };
}

/**
 * 把 RIFF/data 的尺寸字段改写成真实值，音频字节一个不动。
 * 阿里云 qwen-tts 返回的 wav 头是流式占位（data=0x7FFFFFFF），照原样落盘会让下游按错误长度读。
 */
export function normalizeWav(buffer) {
	const info = parseWav(buffer);
	const declaredData = buffer.readUInt32LE(info.dataOffset - 4);
	const declaredRiff = buffer.readUInt32LE(4);
	if (declaredData === info.dataLength && declaredRiff === buffer.length - 8) {
		return { buffer, fixed: false };
	}
	const copy = Buffer.from(buffer);
	copy.writeUInt32LE(info.dataLength, info.dataOffset - 4);
	copy.writeUInt32LE(copy.length - 8, 4);
	return { buffer: copy, fixed: true };
}

/** 差额小于这个值就不补。QQ 侧 Math.round 时小数部分 ≥ 0.97 本来就会进位，补它只是白送空白。 */
const PAD_MIN_MS = 30;

/**
 * 尾部补静音到下一个整秒，让最终 wav 时长天然是整数。
 *
 * NapCat / QQ 侧语音时长按整秒收尾，实测 38% 的合成音频会因此丢掉有声尾巴——TTS 尾部静音
 * 只有 10~67ms，几乎贴着最后一个音节就结束。补到整秒后 floor / round 都切不到有声内容。
 * 非标准 PCM wav 原样返回。
 */
export function padWavToSecond(buffer) {
	let info;
	try {
		info = parseWav(buffer);
	} catch {
		// 补齐是锦上添花，不能因为它把整条语音弄挂。
		return { buffer, paddedMs: 0 };
	}
	if (info.audioFormat !== 1) return { buffer, paddedMs: 0 };
	const frameBytes = info.channels * (info.bitsPerSample / 8);
	const totalFrames = Math.floor(info.dataLength / frameBytes);
	const padFrames = Math.ceil(totalFrames / info.sampleRate) * info.sampleRate - totalFrames;
	const padMs = Math.round((padFrames / info.sampleRate) * 1000);
	if (padMs <= PAD_MIN_MS) return { buffer, paddedMs: 0 };
	const seen = info.dataOffset + info.dataLength;
	const padded = Buffer.concat([buffer.subarray(0, seen), Buffer.alloc(padFrames * frameBytes), buffer.subarray(seen)]);
	// 先自己把 data 尺寸写成补齐后的真实值：normalizeWav 只会把它改成「原有音频字节数」，
	// 不先改就会被截回原值，尾部静音成了孤儿。
	padded.writeUInt32LE(info.dataLength + padFrames * frameBytes, info.dataOffset - 4);
	return { buffer: normalizeWav(padded).buffer, paddedMs: padMs };
}

/**
 * TTS 返回的 WAV 依次做「修头 + 补静音到整秒」；不是合法 WAV 就原样返回。
 * 只返回 Buffer，避免调用方漏看 paddedMs 又白等。
 */
export function fixWavForVoice(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length === 0) return buffer;
	try {
		const normalized = normalizeWav(buffer);
		return padWavToSecond(normalized.buffer).buffer;
	} catch {
		return buffer;
	}
}
