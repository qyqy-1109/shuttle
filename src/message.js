export const ACTS = ['propose', 'critique', 'measure', 'approve', 'reject', 'claim', 'status'];
export const OPS = ['correction', 'release'];

export class ValidationError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'ValidationError';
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
}