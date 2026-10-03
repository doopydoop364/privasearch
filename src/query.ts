/** A site constraint is explicit; all other search syntax remains inert text. */
export function parseQuery(raw: string): { text: string; site?: string } {
  let site: string | undefined;
  const text = raw.replace(/(?:^|\s)site:([^\s]+)/gi, (whole, value: string) => {
    if (site || !/^[\p{L}\p{N}.-]+$/u.test(value)) return whole;
    try {
      const host = new URL(`https://${value}`).hostname.replace(/\.$/, '').toLowerCase();
      if (!host.includes('.') || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return whole;
      site = host; return ' ';
    } catch { return whole; }
  }).trim();
  return site ? { text, site } : { text };
}

export const withinSite = (host: string, site: string): boolean => host === site || host.endsWith(`.${site}`);
