export const ACTS = ['propose', 'critique', 'measure', 'approve', 'reject', 'claim', 'status'];
export const OPS = ['correction', 'release'];

export class ValidationError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ValidationError';
  }
}

// 数字口径的唯一检查点（契约 3.8）：安全整数、非 -0、非 NaN/Infinity。
// 其他语言里 JSON.stringify 的等价物对浮点、-0、大整数的输出不一致，
// 一旦进了哈希层就是跨实现不可复现的断链源。
function assertSafeJsonNumbers(value, path) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || Object.is(value, -0) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      throw new ValidationError(`${path}: numbers must be safe integers (|n| <= 2^53-1, no -0); send decimals as strings`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertSafeJsonNumbers(value[i], `${path}[${i}]`);
    return;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) assertSafeJsonNumbers(value[key], `${path}.${key}`);
  }
}

export function validateMessageShape(input) {
  if (!input || typeof input !== 'object') throw new ValidationError('message must be an object');
  if (!ACTS.includes(input.act)) throw new ValidationError(`act missing or unknown: ${input.act}`);
  if (typeof input.from !== 'string' || !input.from) throw new ValidationError('from required');
  if (!input.payload || typeof input.payload !== 'object') throw new ValidationError('payload required');
  if (input.op !== undefined && !OPS.includes(input.op)) throw new ValidationError(`unknown op: ${input.op}`);
  if (input.op === 'correction' && !input.re) throw new ValidationError('correction requires re → original id');
  if (input.op === 'release' && (input.act !== 'claim' || !input.re)) {
    throw new ValidationError('release only for claim, requires re → claim id');
  }
  if (input.act === 'claim' && input.op !== 'release') {
    const p = input.payload;
    if (!Array.isArray(p.paths) || p.paths.length === 0 || p.paths.some(x => typeof x !== 'string')) {
      throw new ValidationError('claim requires payload.paths (non-empty string array)');
    }
    if (typeof p.leaseMs !== 'number' || p.leaseMs <= 0) throw new ValidationError('claim requires positive payload.leaseMs');
  }
  if (input.act === 'propose' && (typeof input.payload.acceptance !== 'string' || !input.payload.acceptance.trim())) {
    throw new ValidationError('propose requires payload.acceptance (falsifiable criteria)');
  }
  if (input.evidence !== undefined && !Array.isArray(input.evidence)) throw new ValidationError('evidence must be array');
  // P3 契约 3.8（跨语言哈希互认）：payload / evidence 内的数字只允许安全整数。
  // 理由：JSON.stringify 是 JS 语义——Python 的 1.0 序列化成 "1.0"、Go 的浮点格式、
  // 以及 -0 的处理各语言都不同；同一个值在两种语言里规范化出不同字节，哈希就对不上。
  // 所以协议层只接受整数，小数一律由发送方自己转成字符串（十进制表示是它自己的约定）。
  assertSafeJsonNumbers(input.payload, 'payload');
  if (input.evidence !== undefined) assertSafeJsonNumbers(input.evidence, 'evidence');
}