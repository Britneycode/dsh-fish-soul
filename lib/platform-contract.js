// 预留平台插件命名空间。此文件只定义身份编码，不加载插件或接收真实消息。
const PREFIX = 'platform:';
const fields = ['platform', 'account', 'peer', 'conversation'];

export function isPlatformChannel(value) {
	return typeof value === 'string' && value.startsWith(PREFIX);
}

function validIdentity(identity) {
	return identity !== null && typeof identity === 'object' && !Array.isArray(identity)
		&& Object.keys(identity).length === fields.length
		&& fields.every((key) => typeof identity[key] === 'string' && identity[key].length > 0
			&& identity[key].trim() === identity[key] && Buffer.byteLength(identity[key], 'utf8') <= 256
			&& !/[\u0000-\u001f\u007f]/u.test(identity[key]))
		&& /^[a-z][a-z0-9-]{0,47}$/.test(identity.platform);
}

/** 四个字段一起参与会话标识；显示名不参与身份。 */
export function platformChannelId(identity) {
	if (!validIdentity(identity)) throw new TypeError('invalid platform identity');
	const value = fields.map((key) => identity[key]);
	return PREFIX + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

/** 只接受本编码器产生的规范形式；非法值返回 null。 */
export function parsePlatformChannelId(channelId) {
	if (!isPlatformChannel(channelId)) return null;
	const encoded = channelId.slice(PREFIX.length);
	if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length > 5500) return null;
	try {
		const value = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
		if (!Array.isArray(value) || value.length !== fields.length) return null;
		const identity = Object.fromEntries(fields.map((key, i) => [key, value[i]]));
		return validIdentity(identity) && platformChannelId(identity) === channelId ? identity : null;
	} catch { return null; }
}
