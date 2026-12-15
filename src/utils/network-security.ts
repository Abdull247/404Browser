import { lookup } from "node:dns/promises";
import net from "node:net";
import { AppError, errors } from "./errors.js";

export interface NetworkGuardOptions {
  /**
   * Test-only escape hatch used by the local integration test page.
   * The production server never enables this.
   */
  allowPrivateNetwork?: boolean;
}

export interface ValidatedUrl {
  url: URL;
  addresses: string[];
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".lan", ".corp", ".intranet"];

/**
 * Application-level SSRF guard. It validates URL schemes, hostnames and every
 * resolved IP address. The egress proxy calls it again at connection time and
 * connects to the validated IP, so a second DNS answer cannot redirect the
 * connection to a private address.
 *
 * Blocked IPv4 ranges include loopback, RFC 1918 private ranges, carrier-grade
 * NAT, link-local (including cloud metadata), documentation, benchmark,
 * multicast and reserved ranges. Blocked IPv6 ranges include loopback,
 * unspecified, unique-local, link-local, multicast, documentation, NAT64,
 * Teredo, 6to4 and other special-purpose ranges.
 */
export class NetworkGuard {
  private readonly blockList = new net.BlockList();
  readonly allowPrivateNetwork: boolean;

  constructor(options: NetworkGuardOptions = {}) {
    this.allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.addIPv4Rules();
    this.addIPv6Rules();
  }

  private addIPv4Rules(): void {
    const subnets: ReadonlyArray<readonly [string, number]> = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.88.99.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    for (const [network, prefix] of subnets) {
      this.blockList.addSubnet(network, prefix, "ipv4");
    }
  }

  private addIPv6Rules(): void {
    const subnets: ReadonlyArray<readonly [string, number]> = [
      ["::", 128],
      ["::1", 128],
      ["64:ff9b::", 96],
      ["64:ff9b:1::", 48],
      ["100::", 64],
      ["2001::", 23],
      ["2001:db8::", 32],
      ["2002::", 16],
      ["3fff::", 20],
      ["5f00::", 16],
      ["fc00::", 7],
      ["fe80::", 10],
      ["fec0::", 10],
      ["ff00::", 8],
    ];
    for (const [network, prefix] of subnets) {
      this.blockList.addSubnet(network, prefix, "ipv6");
    }
  }

  isBlockedAddress(address: string): boolean {
    if (this.allowPrivateNetwork) return false;

    const withoutZone = address.includes("%") ? address.slice(0, address.indexOf("%")) : address;
    const family = net.isIP(withoutZone);
    if (family === 0) return true;

    // Node's BlockList applies IPv4 rules to IPv4-mapped IPv6 addresses as well.
    return this.blockList.check(withoutZone, family === 4 ? "ipv4" : "ipv6");
  }

  private assertAddressAllowed(address: string): void {
    if (this.isBlockedAddress(address)) {
      throw errors.destinationBlocked("The destination resolves to a blocked network address.");
    }
  }

  /**
   * Resolve a hostname and validate all returned addresses. IP literals skip DNS.
   * Throws DESTINATION_BLOCKED for forbidden targets and DNS_RESOLUTION_FAILED
   * when no address can be resolved.
   */
  async resolveAndValidate(hostname: string): Promise<string[]> {
    const stripped = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

    if (net.isIP(stripped) !== 0) {
      this.assertAddressAllowed(stripped);
      return [stripped];
    }

    const host = stripped.replace(/\.+$/, "").toLowerCase();
    if (host.length === 0 || host.length > 253) {
      throw errors.destinationBlocked("The destination host name is not allowed.");
    }

    if (!this.allowPrivateNetwork) {
      if (
        host === "localhost" ||
        !host.includes(".") ||
        BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
      ) {
        throw errors.destinationBlocked("The destination host name is not allowed.");
      }
    }

    let results: Array<{ address: string; family: number }>;
    try {
      results = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new AppError("DNS_RESOLUTION_FAILED", "The destination host could not be resolved.", 502);
    }

    if (results.length === 0) {
      throw new AppError("DNS_RESOLUTION_FAILED", "The destination host could not be resolved.", 502);
    }

    // Every answer must be public. A mixed public/private answer is rejected.
    for (const result of results) {
      this.assertAddressAllowed(result.address);
    }

    return results.map((result) => result.address);
  }

  /**
   * Validate a full URL. Intended for request interception where every failure
   * means the request must not leave the browser.
   */
  async assertUrlAllowed(input: string | URL): Promise<ValidatedUrl> {
    let url: URL;
    try {
      url = input instanceof URL ? new URL(input.href) : new URL(input);
    } catch {
      throw errors.destinationBlocked("The destination URL is not valid.");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw errors.destinationBlocked("Only http and https URLs are allowed.");
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw errors.destinationBlocked("URLs with embedded credentials are not allowed.");
    }

    const addresses = await this.resolveAndValidate(url.hostname);
    return { url, addresses };
  }
}
