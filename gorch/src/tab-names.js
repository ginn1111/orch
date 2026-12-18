const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** CAO's name for a running step's tab: `{agent}-{4 hex}`. */
export const isCaoTabName = (label, agent) => new RegExp(`^${escapeRegExp(agent)}-[0-9a-f]{4}$`).test(label ?? '');

/** The plugin's name for a settled step's tab. */
export const settledTabName = (role, attempt) => `${role} #${attempt}`;
