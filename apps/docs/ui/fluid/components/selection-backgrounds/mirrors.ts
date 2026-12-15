/** Mirror hosts use IDs so view inputs and Models never need native nodes.
 * Hosts share the table's containing root and use its coordinate system. */
function parseMirrorIds(raw: string | null): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(value)
      ? [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      : [];
  } catch {
    /* An absent or externally changed presentation attribute has no hosts. */
    return [];
  }
}
export function resolveMirrors(root: HTMLElement, attribute: string) {
  const ids = parseMirrorIds(root.getAttribute(attribute));
  const owner = root.getRootNode() as Document | ShadowRoot;
  // A root the renderer has just detached is its own root node: no hosts.
  if (typeof owner.getElementById !== 'function') return { hosts: [], enabled: ids.length > 0 };
  const hosts = ids.flatMap((id) => {
    const host = owner.getElementById(id);
    return host instanceof HTMLElement &&
      host !== root &&
      !host.closest('[data-slot=selection-fill]')
      ? [host]
      : [];
  });
  return { hosts, enabled: ids.length > 0 };
}
