import * as dns from 'dns';
import * as net from 'net';

/**
 * NOC-479: SSRF guard for Connect Application URL scanning.
 *
 * The scan engine fetches arbitrary user-supplied targets from inside our
 * network, so every target is validated before any connection is made:
 *
 * - no embedded credentials (user:pass@host) — they would be forwarded and
 *   are the classic credential-leak vector in URL monitors
 * - http/https only (no file:, gopher:, ftp: and friends)
 * - the hostname must resolve exclusively to public addresses — loopback,
 *   link-local (including the 169.254.169.254 cloud metadata endpoint),
 *   RFC1918, CGNAT, multicast and reserved ranges are refused
 * - redirects are followed manually and every hop is re-validated, so a
 *   public 302 cannot bounce the scan into the private network
 *
 * Residual risk: DNS rebinding between the validation lookup and the fetch
 * (TOCTOU). The window is bounded by resolving every A/AAAA record up front;
 * a full pin-and-connect fix needs a custom dispatcher and is out of scope.
 */

export const MAX_URL_LENGTH = 2048;
export const MAX_TCP_TARGET_LENGTH = 2048;

export type ValidationResult =
  | { ok: true; url: URL }
  | { ok: false; error: string };

export type TcpValidationResult =
  | { ok: true; host: string; port: number }
  | { ok: false; error: string };

const IPV4_PRIVATE_RANGES: { base: number; bits: number; label: string }[] = [
  { base: ipv4ToInt('0.0.0.0'), bits: 8, label: 'this-network' },
  { base: ipv4ToInt('10.0.0.0'), bits: 8, label: 'private' },
  { base: ipv4ToInt('100.64.0.0'), bits: 10, label: 'carrier-grade-nat' },
  { base: ipv4ToInt('127.0.0.0'), bits: 8, label: 'loopback' },
  { base: ipv4ToInt('169.254.0.0'), bits: 16, label: 'link-local' },
  { base: ipv4ToInt('172.16.0.0'), bits: 12, label: 'private' },
  { base: ipv4ToInt('192.0.0.0'), bits: 24, label: 'ietf-protocol' },
  { base: ipv4ToInt('192.0.2.0'), bits: 24, label: 'documentation' },
  { base: ipv4ToInt('192.168.0.0'), bits: 16, label: 'private' },
  { base: ipv4ToInt('198.18.0.0'), bits: 15, label: 'benchmarking' },
  { base: ipv4ToInt('198.51.100.0'), bits: 24, label: 'documentation' },
  { base: ipv4ToInt('203.0.113.0'), bits: 24, label: 'documentation' },
  { base: ipv4ToInt('224.0.0.0'), bits: 4, label: 'multicast' },
  { base: ipv4ToInt('240.0.0.0'), bits: 4, label: 'reserved' },
];

const IPV6_BLOCKED_PREFIXES: { prefix32: number; bits: number; label: string }[] = [
  // fe80::/10 link-local
  { prefix32: ipv6Prefix32('fe80::'), bits: 10, label: 'link-local' },
  // fc00::/7 unique local
  { prefix32: ipv6Prefix32('fc00::'), bits: 7, label: 'unique-local' },
  // ff00::/8 multicast
  { prefix32: ipv6Prefix32('ff00::'), bits: 8, label: 'multicast' },
  // 2001:db8::/32 documentation
  { prefix32: ipv6Prefix32('2001:db8::'), bits: 32, label: 'documentation' },
];

const IPV6_EXACT_BLOCKED: { address: string; label: string }[] = [
  { address: '::', label: 'unspecified' },
  { address: '::1', label: 'loopback' },
];

function ipv4ToInt(value: string): number {
  const parts = value.split('.').map((part) => Number.parseInt(part, 10));
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * First 32 bits of an IPv6 address as a number, so prefix comparisons up to
 * /32 are exact (e.g. 2001:db8::/32 must not swallow the whole 2001::/16).
 */
function ipv6Prefix32(value: string): number {
  const hextets = expandIpv6(value);
  return ((hextets[0] << 16) | hextets[1]) >>> 0;
}

function expandIpv6(value: string): number[] {
  const [head, tail = ''] = value.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail ? tail.split(':').filter(Boolean) : [];
  const missing = 8 - headParts.length - tailParts.length;
  const full = [
    ...headParts.map((part) => Number.parseInt(part || '0', 16)),
    ...Array.from({ length: Math.max(missing, 0) }, () => 0),
    ...tailParts.map((part) => Number.parseInt(part || '0', 16)),
  ];
  while (full.length < 8) full.push(0);
  return full.slice(0, 8);
}

function normalizeIpv6(value: string): string {
  return expandIpv6(value.replace(/^\[|\]$/g, ''))
    .map((hextet) => hextet.toString(16))
    .join(':');
}

export function isPrivateIPv4(ip: string): { blocked: boolean; label?: string } {
  const value = ipv4ToInt(ip);
  for (const range of IPV4_PRIVATE_RANGES) {
    const mask = range.bits === 0 ? 0 : (0xffffffff << (32 - range.bits)) >>> 0;
    if ((value & mask) === (range.base & mask)) {
      return { blocked: true, label: range.label };
    }
  }
  if (ip === '255.255.255.255') {
    return { blocked: true, label: 'broadcast' };
  }
  return { blocked: false };
}

function ipv6MatchesPrefix(ip: string): { blocked: boolean; label?: string } {
  const normalized = normalizeIpv6(ip);
  for (const entry of IPV6_EXACT_BLOCKED) {
    if (normalized === normalizeIpv6(entry.address)) {
      return { blocked: true, label: entry.label };
    }
  }
  const prefix32 = ipv6Prefix32(ip);
  for (const range of IPV6_BLOCKED_PREFIXES) {
    const mask = range.bits === 0 ? 0 : (0xffffffff << (32 - range.bits)) >>> 0;
    if ((prefix32 & mask) === (range.prefix32 & mask)) {
      return { blocked: true, label: range.label };
    }
  }
  return { blocked: false };
}

function extractEmbeddedIPv4(ip: string): string | null {
  const dotted = ip.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dotted) return dotted[1];
  // ::ffff:a.b.c.d and 64:ff9b::a.b.c.d forms surface the dotted tail through
  // net normalisation already; handle the hex form explicitly.
  const mapped = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (mapped) {
    const high = Number.parseInt(mapped[1], 16);
    const low = Number.parseInt(mapped[2], 16);
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }
  return null;
}

export function isPrivateAddress(ip: string): { blocked: boolean; label?: string } {
  if (net.isIPv4(ip)) {
    return isPrivateIPv4(ip);
  }
  if (net.isIPv6(ip)) {
    const normalized = ip.toLowerCase().replace(/^\[|\]$/g, '');
    const embedded = extractEmbeddedIPv4(normalized);
    if (embedded && net.isIPv4(embedded)) {
      const embeddedResult = isPrivateIPv4(embedded);
      if (embeddedResult.blocked) return embeddedResult;
    }
    const prefixed = ipv6MatchesPrefix(normalized);
    if (prefixed.blocked) return prefixed;
    // 64:ff9b::/96 NAT64 embeds an IPv4 address in the low 32 bits.
    if (/^64:ff9b:/.test(normalized)) {
      const embeddedNAT64 = extractEmbeddedIPv4(normalized);
      if (embeddedNAT64) return isPrivateIPv4(embeddedNAT64);
    }
    return { blocked: false };
  }
  return { blocked: true, label: 'malformed' };
}

export interface HostResolutionCheck {
  ok: boolean
  error?: string
  addresses: string[]
}

/**
 * Resolve a hostname and refuse the target when any record lands in a
 * private, loopback, link-local or otherwise non-public range.
 */
export async function assertPublicHost(
  hostname: string,
  lookup: (hostname: string) => Promise<dns.LookupAddress[]> = defaultLookup,
): Promise<HostResolutionCheck> {
  const bare = hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (bare === 'localhost' || bare.endsWith('.localhost')) {
    return { ok: false, error: 'target host is not allowed', addresses: [] };
  }

  if (net.isIP(bare)) {
    const verdict = isPrivateAddress(bare);
    if (verdict.blocked) {
      return { ok: false, error: 'target address is not allowed', addresses: [bare] };
    }
    return { ok: true, addresses: [bare] };
  }

  let addresses: dns.LookupAddress[];
  try {
    addresses = await lookup(bare);
  } catch {
    return { ok: false, error: 'target host could not be resolved', addresses: [] };
  }

  if (addresses.length === 0) {
    return { ok: false, error: 'target host could not be resolved', addresses: [] };
  }

  for (const entry of addresses) {
    const verdict = isPrivateAddress(entry.address);
    if (verdict.blocked) {
      return { ok: false, error: 'target address is not allowed', addresses: addresses.map((a) => a.address) };
    }
  }

  return { ok: true, addresses: addresses.map((entry) => entry.address) };
}

function defaultLookup(hostname: string): Promise<dns.LookupAddress[]> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function hasWhitespace(value: string): boolean {
  return /\s/.test(value);
}

/**
 * Validate an http or https check target. Anything carrying credentials, a
 * non-http scheme, whitespace, or an oversize payload is refused before the
 * request is built.
 */
export function validateHttpUrl(raw: unknown): ValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'url must be a string' };
  }
  const target = raw.trim();
  if (!target) {
    return { ok: false, error: 'url is required' };
  }
  if (target.length > MAX_URL_LENGTH) {
    return { ok: false, error: `url must be at most ${MAX_URL_LENGTH} characters` };
  }
  if (hasWhitespace(target)) {
    return { ok: false, error: 'url must not contain whitespace' };
  }

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    return { ok: false, error: 'url must be a valid URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'url must use http or https' };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'url must include a hostname' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'url must not contain embedded credentials' };
  }
  return { ok: true, url: parsed };
}

/**
 * Validate a host:port TCP check target. No scheme, no path, no credentials.
 */
export function validateTcpTarget(raw: unknown): TcpValidationResult {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'checkTarget must be a string' };
  }
  const target = raw.trim();
  if (!target) {
    return { ok: false, error: 'checkTarget is required' };
  }
  if (target.length > MAX_TCP_TARGET_LENGTH) {
    return { ok: false, error: `checkTarget must be at most ${MAX_TCP_TARGET_LENGTH} characters` };
  }
  if (hasWhitespace(target)) {
    return { ok: false, error: 'checkTarget must not contain whitespace' };
  }
  if (target.includes('@')) {
    return { ok: false, error: 'checkTarget must not contain credentials' };
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(target)) {
    return { ok: false, error: 'check target must use host:port without a URL scheme' };
  }

  let parsed: URL;
  try {
    parsed = new URL(`tcp://${target}`);
  } catch {
    return { ok: false, error: 'enter a valid host and port, for example api.example.com:443' };
  }
  if (!parsed.hostname || !parsed.port) {
    return { ok: false, error: 'check target must include a host and port' };
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    return { ok: false, error: 'check target must not include a path' };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: 'check target must not include a query or fragment' };
  }

  const port = Number.parseInt(parsed.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'check target port must be between 1 and 65535' };
  }
  return { ok: true, host: parsed.hostname, port };
}