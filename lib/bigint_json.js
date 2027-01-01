// © Vexify 2026 All Rights Reserved.
/**
 * BigInt 安全的 JSON 序列化（Issue #38）。
 *
 * 行数据里可能出现 >2^53 的 BigInt（integer/int/bigint 列）。原生
 * JSON.stringify 遇到 BigInt 直接抛 "Do not know how to serialize a BigInt"，
 * 于是 WAL、事务快照、统计等路径会整条失败。
 *
 * 这里用一个单键标记对象 `{ __jsql_bigint__: "9223372036854775807" }`
 * 在 JSON 中无损往返；反序列化时还原成 BigInt。只有「对象恰好只有这一个键」
 * 时才还原，尽量避免误伤用户自己的同名字段。
 */

const MARKER = '__jsql_bigint__';
const DATE_MARKER = '__jsql_date__';
const BUFFER_MARKER = '__jsql_buffer__';
// #169：用户数据里恰好有 { __jsql_bigint__: "123" } 时，用 NUL 前缀转义，
// reviver 只还原没有被转义的标记，避免把用户对象误改成 BigInt。
const ESCAPE = '\u0000';
// 预序列化内部产出的标记对象（Date / Buffer）打个内部记号，避免在同名字段
// 碰撞转义时把它误当成用户对象再次剥离。
const PRODUCED_MARKER = Symbol('jsql-produced-marker');

function replacer(_key, value) {
    if (typeof value === 'bigint') return { [MARKER]: value.toString() };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0] === MARKER && typeof value[MARKER] === 'string') {
            return { [MARKER]: ESCAPE + value[MARKER] };
        }
    }
    return value;
}

// JSON.stringify 的 replacer 收不到 Date / Buffer（二者在回调前已被原生
// toJSON 转换），必须在序列化前递归把它们替换成标记对象，反序列化再还原。
function preSerialize(value, seen) {
    if (seen && seen.has(value)) {
        throw new TypeError('Converting circular structure to JSON');
    }
    if (value instanceof Date) {
        const m = { [DATE_MARKER]: value.toISOString() };
        m[PRODUCED_MARKER] = true;
        return m;
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
        const m = { [BUFFER_MARKER]: Array.from(value) };
        m[PRODUCED_MARKER] = true;
        return m;
    }
    if (Array.isArray(value)) {
        if (!seen) seen = new Set();
        seen.add(value);
        const arr = value.map(v => preSerialize(v, seen));
        seen.delete(value);
        return arr;
    }
    if (value && typeof value === 'object') {
        if (!seen) seen = new Set();
        seen.add(value);
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = preSerialize(v, seen);
        seen.delete(value);
        // S12-01：业务对象恰好使用内部标记同名键时，给键名加 NUL 前缀转义，
        // reviver 据此剥回普通 plain object，避免把用户数据误还原成 Date/Buffer。
        const keys = Object.keys(out);
        if (keys.length === 1 && !value[PRODUCED_MARKER] &&
            (keys[0] === DATE_MARKER || keys[0] === BUFFER_MARKER || keys[0] === MARKER)) {
            out[ESCAPE + keys[0]] = out[keys[0]];
            delete out[keys[0]];
        }
        return out;
    }
    return value;
}

function reviver(_key, value) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length === 1 && keys[0].startsWith(ESCAPE)) {
            // S12-01：预序列化时按 NUL 前缀转义过的同名字段，剥回普通 plain object，
            // 不还原成 Date / Buffer / BigInt。
            const raw = keys[0].slice(ESCAPE.length);
            if (raw === DATE_MARKER || raw === BUFFER_MARKER || raw === MARKER) {
                return { [raw]: value[keys[0]] };
            }
        }
        if (keys.length === 1 && keys[0] === MARKER && typeof value[MARKER] === 'string') {
            if (value[MARKER].startsWith(ESCAPE)) {
                return { [MARKER]: value[MARKER].slice(ESCAPE.length) };
            }
            try { return BigInt(value[MARKER]); } catch (_) { return value; }
        }
        if (keys.length === 1 && keys[0] === DATE_MARKER && typeof value[DATE_MARKER] === 'string') {
            const d = new Date(value[DATE_MARKER]);
            return Number.isNaN(d.getTime()) ? value : d;
        }
        if (keys.length === 1 && keys[0] === BUFFER_MARKER && Array.isArray(value[BUFFER_MARKER])) {
            return Buffer.from(value[BUFFER_MARKER]);
        }
    }
    return value;
}

// 递归探测行数据里是否含 Date / Buffer：原生 JSON.stringify 对二者不抛错，
// fast path 若跳过 replacer，标记就不会写入，反序列化时无法还原。
function hasDateOrBuffer(value) {
    if (value instanceof Date) return true;
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) return true;
    if (Array.isArray(value)) return value.some(hasDateOrBuffer);
    if (value && typeof value === 'object') return Object.values(value).some(hasDateOrBuffer);
    return false;
}

function stringify(value, space) {
    // 快路径：绝大多数行不含 BigInt / 标记对象。replacer 会对每个属性回调一次，
    // 百万行批量写入时是主要 CPU 开销；这里先走原生无 replacer 序列化，
    // 仅在结果里出现标记（需要 #169 转义）、含 Date/Buffer，或抛 BigInt
    // TypeError 时回退慢路径。
    try {
        const text = JSON.stringify(value, undefined, space);
        if (typeof text === 'string' && text.indexOf(MARKER) === -1 && !hasDateOrBuffer(value)) {
            return text;
        }
        return JSON.stringify(preSerialize(value), replacer, space);
    } catch (e) {
        if (e instanceof TypeError) return JSON.stringify(preSerialize(value), replacer, space);
        throw e;
    }
}

function parse(text) {
    // #354：带 UTF-8 BOM 的文件直接喂给 JSON.parse 会抛 Unexpected token，
    // 统一在这里剥掉前导 BOM，API/CLI 字符串路径都能受益。
    if (typeof text === 'string' && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text, reviver);
}

module.exports = { stringify, parse, MARKER };
