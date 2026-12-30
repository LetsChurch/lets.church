import { isIP } from 'node:net';

// Public traffic reaches the applications through Cloudflare Tunnel. Prefer the
// Cloudflare-owned header so callers cannot choose their rate-limit bucket; the
// remaining headers support local and direct/internal deployments.
const headerNames = Object.freeze([
  'CF-Connecting-IP',
  'X-Client-IP',
  'X-Forwarded-For',
  'HTTP-X-Forwarded-For',
  'Fly-Client-IP',
  'Fastly-Client-Ip',
  'True-Client-Ip',
  'X-Real-IP',
  'X-Cluster-Client-IP',
  'X-Forwarded',
  'Forwarded-For',
  'Forwarded',
  'DO-Connecting-IP',
  'oxygen-buyer-ip',
] as const);

/** Return the first valid client IP from trusted-header preference order. */
export function getClientIpAddress(headers: Headers): string | null {
  const ipAddress = headerNames
    .flatMap((headerName) => {
      const value = headers.get(headerName);
      if (headerName === 'Forwarded') return parseForwardedHeader(value);
      if (!value?.includes(',')) return value;
      return value.split(',').map((ip) => ip.trim());
    })
    .find((ip) => ip !== null && isIP(ip) !== 0);

  return ipAddress ?? null;
}

function parseForwardedHeader(value: string | null): string | null {
  if (!value) return null;
  for (const part of value.split(';')) {
    if (part.startsWith('for=')) return part.slice(4);
  }
  return null;
}

/**
 * The network a client IP stands for: an IPv4 address itself (IPv4-mapped
 * IPv6 included), or an IPv6 address's /64, which one host usually holds
 * whole and could otherwise rotate through.
 */
export function clientNetwork(clientIp: string): string {
  const written = clientIp.trim().toLowerCase();
  if (isIP(written) !== 6) return written;
  // A zone id (`fe80::1%eth0`) names a local interface, not part of the
  // address, and isIP accepts any text there, colons included.
  const groups = ipv6Groups(written.split('%')[0]!);
  // IPv4-mapped, written `::ffff:192.0.2.1` or `::ffff:c000:201`.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi = 0, lo = 0] = groups.slice(6);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/**
 * The eight 16-bit groups of a valid IPv6 address. A dotted IPv4 tail
 * (`64:ff9b::192.0.2.1`) is the last two groups, so it is rewritten in hex
 * before `::` is expanded.
 */
function ipv6Groups(ip: string): Array<number> {
  const hex = ip.replace(
    /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
    (_, a: string, b: string, c: string, d: string) =>
      `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`,
  );
  const [head = '', tail = ''] = hex.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const parts = hex.includes('::')
    ? [
        ...left,
        ...Array<string>(8 - left.length - right.length).fill('0'),
        ...right,
      ]
    : left;
  return parts.map((g) => parseInt(g, 16));
}
