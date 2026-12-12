// The name rules shared by the config and the job schema.

// Machine and project ids.
export const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// A collector entry's merge name.
export const ENTRY_NAME = /^[a-z0-9][a-z0-9_@.-]{0,63}$/;
// The longest `worktree` template or value.
export const WORKTREE_MAX = 80;

export const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The optional `projectId` and `worktree` of a project pattern ({ match, label, projectId?, worktree? }); throws a TypeError naming `what`.
export function checkProjectFields(p, what) {
  if (p.projectId !== undefined && !(typeof p.projectId === 'string' && ID.test(p.projectId))) {
    throw new TypeError(`${what}.projectId: lowercase letters, digits, "-" or "_" (max 32)`);
  }
  if (p.worktree !== undefined && !(typeof p.worktree === 'string' && p.worktree.length <= WORKTREE_MAX)) {
    throw new TypeError(`${what}.worktree: a template of at most ${WORKTREE_MAX} characters`);
  }
}
