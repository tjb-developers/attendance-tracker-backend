import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

// Force IPv4-first globally so broken NIC IPv6 DNS sinkholes are never preferred over IPv4
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  // Ignore if unsupported by runtime
}

const DEFAULT_PUBLIC_DNS = ['8.8.8.8', '1.1.1.1', '8.8.4.4', '1.0.0.1'];
const DNS_CACHE_TTL_MS = 5 * 60 * 1000;
const dnsCache = new Map(); // hostname -> { ips: string[], expiresAt: number }

/**
 * Returns true if an IPv4/IPv6 address is private, loopback, link-local,
 * CGNAT, or matches an office/NIC DNS walled-garden sinkhole (e.g. 10.40.124.9).
 */
export function isSinkholeOrPrivateIp(ip) {
  const addr = String(ip || '').trim().toLowerCase();
  if (!addr) return true;

  if (net.isIPv4(addr)) {
    const parts = addr.split('.').map(Number);
    if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // 0.0.0.0/8, 10.0.0.0/8 (incl. 10.40.124.9), loopback
    if (a === 169 && b === 254) return true; // Link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // Multicast / reserved
    return false;
  }

  if (net.isIPv6(addr)) {
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('fc') || addr.startsWith('fd')) return true; // ULA
    if (addr.startsWith('fe8') || addr.startsWith('fe9') || addr.startsWith('fea') || addr.startsWith('feb')) return true;
    if (addr.startsWith('::ffff:')) {
      return isSinkholeOrPrivateIp(addr.slice(7));
    }
    return false;
  }

  return true;
}

function osLookupIpv4(hostname) {
  return new Promise((resolve) => {
    dns.lookup(hostname, { family: 4, all: true }, (err, records) => {
      if (err || !Array.isArray(records)) return resolve([]);
      const publicIps = records
        .map(r => r?.address)
        .filter(ip => net.isIPv4(ip) && !isSinkholeOrPrivateIp(ip));
      resolve([...new Set(publicIps)]);
    });
  });
}

function udpResolveIpv4(hostname, dnsServers = DEFAULT_PUBLIC_DNS, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ips) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ips);
    };

    const timer = setTimeout(() => finish([]), timeoutMs);
    timer.unref?.();

    try {
      const resolver = new dns.Resolver();
      resolver.setServers(dnsServers.length > 0 ? dnsServers : DEFAULT_PUBLIC_DNS);
      resolver.resolve4(hostname, (err, addresses) => {
        if (err || !Array.isArray(addresses)) return finish([]);
        const publicIps = addresses.filter(ip => net.isIPv4(ip) && !isSinkholeOrPrivateIp(ip));
        finish([...new Set(publicIps)]);
      });
    } catch {
      finish([]);
    }
  });
}

function fetchDohJson(dohUrl, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      dohUrl,
      {
        headers: { Accept: 'application/dns-json' },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`DoH HTTP ${res.statusCode}`));
        }
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(raw);
            const ips = (Array.isArray(parsed?.Answer) ? parsed.Answer : [])
              .filter(a => a?.type === 1 && typeof a?.data === 'string')
              .map(a => a.data.trim())
              .filter(ip => net.isIPv4(ip) && !isSinkholeOrPrivateIp(ip));
            if (ips.length > 0) {
              resolve([...new Set(ips)]);
            } else {
              reject(new Error('No valid public IPv4 answers in DoH response'));
            }
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('DoH request timed out')));
    req.on('error', reject);
  });
}

async function dohResolveIpv4(hostname, timeoutMs = 2500) {
  const encoded = encodeURIComponent(hostname);
  try {
    return await Promise.any([
      fetchDohJson(`https://1.1.1.1/dns-query?name=${encoded}&type=A`, timeoutMs),
      fetchDohJson(`https://8.8.8.8/resolve?name=${encoded}&type=A`, timeoutMs),
      fetchDohJson(`https://dns.google/resolve?name=${encoded}&type=A`, timeoutMs)
    ]);
  } catch {
    return [];
  }
}

/**
 * Resolves a public IPv4 list for `hostname`, automatically bypassing OS/NIC DNS sinkholes
 * (e.g. 10.40.124.9) and broken IPv6 routes via public DNS (8.8.8.8 / 1.1.1.1) and DoH.
 */
export async function resolvePublicIpv4(hostname, { dnsServers = DEFAULT_PUBLIC_DNS, fallbackIps = [] } = {}) {
  const cleanHost = String(hostname || '').trim().toLowerCase();
  if (!cleanHost) return [];
  if (net.isIPv4(cleanHost)) return [cleanHost];

  const cached = dnsCache.get(cleanHost);
  if (cached && cached.expiresAt > Date.now() && cached.ips.length > 0) {
    return cached.ips;
  }

  // Tier 1: Fast OS IPv4 lookup (accepted ONLY if not a private/sinkhole IP)
  let ips = await osLookupIpv4(cleanHost);

  // Tier 2: Direct UDP query to Google/Cloudflare DNS (bypasses router DHCP DNS sinkhole)
  if (ips.length === 0) {
    ips = await udpResolveIpv4(cleanHost, dnsServers);
  }

  // Tier 3: DNS-over-HTTPS over port 443 (bypasses UDP port 53 interception)
  if (ips.length === 0) {
    ips = await dohResolveIpv4(cleanHost);
  }

  if (ips.length > 0) {
    dnsCache.set(cleanHost, {
      ips,
      staleIps: ips,
      expiresAt: Date.now() + DNS_CACHE_TTL_MS
    });
    return ips;
  }

  // Tier 4: Last-known good IPs or configured SUPABASE_FALLBACK_IPS
  if (cached?.staleIps?.length > 0) {
    return cached.staleIps;
  }
  const cleanFallbacks = (fallbackIps || []).filter(ip => net.isIPv4(ip) && !isSinkholeOrPrivateIp(ip));
  return cleanFallbacks;
}

export function invalidateDnsCache(hostname) {
  if (hostname) {
    dnsCache.delete(String(hostname).trim().toLowerCase());
  } else {
    dnsCache.clear();
  }
}

function sendHttpRequestWithResolvedIps({ targetUrl, method, headers, bodyBuffer, resolvedIps, signal }) {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const reqHeaders = { ...headers };
    if (!reqHeaders.host && !reqHeaders.Host) {
      reqHeaders.host = targetUrl.host;
    }
    if (bodyBuffer && bodyBuffer.length > 0 && !reqHeaders['content-length'] && !reqHeaders['Content-Length']) {
      reqHeaders['content-length'] = String(bodyBuffer.length);
    } else if (!bodyBuffer && method !== 'GET' && method !== 'HEAD' && !reqHeaders['content-length'] && !reqHeaders['Content-Length']) {
      reqHeaders['content-length'] = '0';
    }

    const requestOptions = {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port ? Number(targetUrl.port) : (isHttps ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers: reqHeaders,
      signal,
      ...(isHttps ? { servername: targetUrl.hostname } : {})
    };

    if (Array.isArray(resolvedIps) && resolvedIps.length > 0) {
      requestOptions.lookup = (_host, opts, cb) => {
        if (typeof opts === 'function') {
          return opts(null, resolvedIps[0], 4);
        }
        if (opts && opts.all) {
          return cb(null, resolvedIps.map(address => ({ address, family: 4 })));
        }
        return cb(null, resolvedIps[0], 4);
      };
    }

    const req = transport.request(requestOptions, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, String(item));
          } else {
            respHeaders.set(k, String(v));
          }
        }
        const status = res.statusCode || 500;
        const nullBodyStatus = status === 204 || status === 205 || status === 304;
        resolve(
          new Response(nullBodyStatus ? null : buf, {
            status,
            statusText: res.statusMessage || '',
            headers: respHeaders
          })
        );
      });
    });

    req.on('error', reject);

    if (bodyBuffer && bodyBuffer.length > 0) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

/**
 * Creates a drop-in `fetch` implementation for @supabase/supabase-js that:
 * - Forces IPv4 & bypasses NIC/office DNS walled-gardens (10.40.124.9 / IPv6 sinkholes)
 * - Falls back cleanly for localhost / private local endpoints
 */
export function createResilientFetch({ dnsServers = DEFAULT_PUBLIC_DNS, fallbackIps = [] } = {}) {
  return async function resilientFetch(input, init = {}) {
    const webReq = new Request(input, init);
    const targetUrl = new URL(webReq.url);
    const host = targetUrl.hostname.toLowerCase();

    // Local development endpoints and cloud serverless runtimes use native fetch directly
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      Boolean(process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME)
    ) {
      return fetch(webReq);
    }

    const headerObj = {};
    webReq.headers.forEach((value, key) => {
      headerObj[key] = value;
    });

    let bodyBuffer = null;
    if (webReq.method !== 'GET' && webReq.method !== 'HEAD') {
      const arr = await webReq.arrayBuffer();
      if (arr && arr.byteLength > 0) {
        bodyBuffer = Buffer.from(arr);
      }
    }

    const ips = await resolvePublicIpv4(host, { dnsServers, fallbackIps });
    try {
      return await sendHttpRequestWithResolvedIps({
        targetUrl,
        method: webReq.method,
        headers: headerObj,
        bodyBuffer,
        resolvedIps: ips,
        signal: webReq.signal
      });
    } catch (err) {
      // Invalidate cached DNS on transient network failure and retry once with fresh lookup
      invalidateDnsCache(host);
      const freshIps = await resolvePublicIpv4(host, { dnsServers, fallbackIps });
      if (freshIps.length > 0 && freshIps.join(',') !== ips.join(',')) {
        return sendHttpRequestWithResolvedIps({
          targetUrl,
          method: webReq.method,
          headers: headerObj,
          bodyBuffer,
          resolvedIps: freshIps,
          signal: webReq.signal
        });
      }
      throw err;
    }
  };
}
