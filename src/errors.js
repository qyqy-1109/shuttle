export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class ClaimConflictError extends Error {
  constructor(conflict) {
    const owner = conflict?.from || conflict?.agentId || 'another agent';
    const paths = Array.isArray(conflict?.paths) ? conflict.paths.join(', ') : '';
    super(`Path claim conflict with ${owner}${paths ? ` on [${paths}]` : ''}`);
    this.name = 'ClaimConflictError';
    this.conflict = conflict;
  }
}
