type NamedRole = { key: string; label: string };

/**
 * Names for a list of project roles. Two roles may share a label and grant different actions (labels are unique per
 * key, not per text), so a label that appears more than once carries its key: the person sees which role is granted.
 * A label may itself end in "(key)"; if adding keys still leaves two names equal, every name carries its key, which is
 * unique.
 */
export function projectRoleNames(roles: readonly NamedRole[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { label } of roles) (seen.has(label) ? shared : seen).add(label);
  const short = (role: NamedRole) => (shared.has(role.label) ? `${role.label} (${role.key})` : role.label);
  const distinct = new Set(roles.map(short)).size === roles.length;
  return (role: NamedRole) => (distinct ? short(role) : `${role.label} (${role.key})`);
}
