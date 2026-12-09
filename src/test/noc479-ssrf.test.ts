import assert from 'assert';
import {
  assertPublicHost,
  isPrivateAddress,
  validateHttpUrl,
  validateTcpTarget,
} from '../apps/ssrf';
import { runAppScan } from '../apps/scan';
import type { ScanDeps } from '../apps/scan';
import type { LookupAddress } from 'dns';

const PUBLIC_LOOKUP = async (): Promise<LookupAddress[]> => [
  { address: '93.184.216.34', family: 4 },
];

function stubDeps(overrides: Partial<ScanDeps> = {}): ScanDeps {
  return {
    lookup: PUBLIC_LOOKUP,
    fetchFn: (async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => 'ok',
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as any,
    ...overrides,
  };
}

describe('NOC-479 SSRF guard', function () {
  describe('isPrivateAddress', function () {
    const blocked: [string, string][] = [
      ['0.0.0.0', 'this-network'],
      ['10.1.2.3', 'private'],
      ['100.64.0.1', 'carrier-grade-nat'],
      ['127.0.0.1', 'loopback'],
      ['169.254.169.254', 'link-local (cloud metadata)'],
      ['172.16.5.4', 'private'],
      ['172.31.255.255', 'private'],
      ['192.168.1.1', 'private'],
      ['192.0.2.10', 'documentation'],
      ['224.0.0.1', 'multicast'],
      ['240.0.0.1', 'reserved'],
      ['255.255.255.255', 'broadcast'],
      ['::1', 'loopback'],
      ['::', 'unspecified'],
      ['fe80::1', 'link-local'],
      ['fc00::1', 'unique-local'],
      ['fd12:3456::1', 'unique-local'],
      ['ff02::1', 'multicast'],
      ['2001:db8::1', 'documentation'],
      ['::ffff:127.0.0.1', 'ipv4-mapped loopback'],
      ['::ffff:169.254.169.254', 'ipv4-mapped metadata'],
      ['64:ff9b::127.0.0.1', 'nat64 loopback'],
    ];

    for (const [address, label] of blocked) {
      it(`blocks ${address} (${label})`, function () {
        assert.strictEqual(isPrivateAddress(address).blocked, true, `${address} must be blocked`);
      });
    }

    const publicAddresses = [
      '93.184.216.34',
      '1.1.1.1',
      '8.8.8.8',
      '172.32.0.1', // just outside 172.16.0.0/12
      '192.169.0.1', // just outside 192.168.0.0/16
      '11.0.0.1', // just outside 10.0.0.0/8
      '2001:4860:4860::8888',
    ];

    for (const address of publicAddresses) {
      it(`allows ${address}`, function () {
        assert.strictEqual(isPrivateAddress(address).blocked, false, `${address} must be allowed`);
      });
    }
  });

  describe('validateHttpUrl', function () {
    it('accepts a plain https URL', function () {
      const result = validateHttpUrl('https://app.example.com/health');
      assert.strictEqual(result.ok, true);
      if (result.ok) assert.strictEqual(result.url.hostname, 'app.example.com');
    });

    it('rejects embedded credentials (the credential-leak vector)', function () {
      for (const url of [
        'https://user:secret@app.example.com',
        'https://token@api.example.com',
        'http://admin:pw@10.0.0.1',
      ]) {
        const result = validateHttpUrl(url);
        assert.strictEqual(result.ok, false, `${url} must be refused`);
        if (!result.ok) assert.match(result.error, /credential/);
      }
    });

    it('rejects non-http schemes', function () {
      for (const url of ['file:///etc/passwd', 'ftp://example.com', 'gopher://example.com']) {
        assert.strictEqual(validateHttpUrl(url).ok, false, `${url} must be refused`);
      }
    });

    it('rejects whitespace, oversize, empty and malformed URLs', function () {
      assert.strictEqual(validateHttpUrl('https://example.com/a b').ok, false);
      assert.strictEqual(validateHttpUrl(`https://example.com/${'a'.repeat(2100)}`).ok, false);
      assert.strictEqual(validateHttpUrl('').ok, false);
      assert.strictEqual(validateHttpUrl('not a url').ok, false);
      assert.strictEqual(validateHttpUrl(undefined as any).ok, false);
    });
  });

  describe('validateTcpTarget', function () {
    it('accepts host:port', function () {
      const result = validateTcpTarget('api.example.com:443');
      assert.strictEqual(result.ok, true);
      if (result.ok) {
        assert.strictEqual(result.host, 'api.example.com');
        assert.strictEqual(result.port, 443);
      }
    });

    it('rejects schemes, credentials, paths and bad ports', function () {
      assert.strictEqual(validateTcpTarget('https://api.example.com').ok, false);
      assert.strictEqual(validateTcpTarget('user:pass@api.example.com:443').ok, false);
      assert.strictEqual(validateTcpTarget('api.example.com:443/health').ok, false);
      assert.strictEqual(validateTcpTarget('api.example.com:443?a=1').ok, false);
      assert.strictEqual(validateTcpTarget('api.example.com:99999').ok, false);
      assert.strictEqual(validateTcpTarget('api.example.com').ok, false);
    });
  });

  describe('assertPublicHost', function () {
    it('refuses localhost labels', async function () {
      const result = await assertPublicHost('localhost', PUBLIC_LOOKUP);
      assert.strictEqual(result.ok, false);
    });

    it('refuses private IP literals', async function () {
      for (const host of ['127.0.0.1', '169.254.169.254', '10.0.0.5', '192.168.0.1', '[::1]']) {
        const result = await assertPublicHost(host, PUBLIC_LOOKUP);
        assert.strictEqual(result.ok, false, `${host} must be refused`);
      }
    });

    it('accepts a public IP literal', async function () {
      const result = await assertPublicHost('93.184.216.34', PUBLIC_LOOKUP);
      assert.strictEqual(result.ok, true);
    });

    it('refuses when any resolved record is private (mixed DNS answer)', async function () {
      const mixed = async (): Promise<LookupAddress[]> => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ];
      const result = await assertPublicHost('rebind.example.com', mixed);
      assert.strictEqual(result.ok, false);
    });

    it('refuses when resolution fails', async function () {
      const failing = async (): Promise<LookupAddress[]> => {
        throw new Error('ENOTFOUND');
      };
      const result = await assertPublicHost('nope.example.com', failing);
      assert.strictEqual(result.ok, false);
    });
  });
});

describe('NOC-479 scan execution', function () {
  it('records a passing http probe with a measured latency', async function () {
    let ticks = 0;
    // The clock advances 42ms after the start timestamp is taken, so the
    // recorded latency is the measured elapsed time, not a fabricated value.
    const now = () => {
      ticks += 1;
      return ticks === 1 ? 1_000 : 1_042;
    };
    const outcome = await runAppScan(
      {
        checkType: 'http',
        url: 'https://app.example.com',
        checkTarget: 'https://app.example.com/health',
        checkTimeoutSec: 5,
      },
      stubDeps({
        now,
        fetchFn: (async () => ({
          status: 200,
          headers: { get: () => null },
          text: async () => 'healthy',
          arrayBuffer: async () => new TextEncoder().encode('healthy').buffer as ArrayBuffer,
        })) as any,
      }),
    );
    assert.deepStrictEqual(outcome, {
      status: 'pass',
      statusCode: 200,
      latencyMs: 42,
      errorType: null,
      errorDetail: null,
    });
  });

  it('fails an http probe that answers 5xx', async function () {
    const outcome = await runAppScan(
      { checkType: 'http', url: 'https://app.example.com', checkTarget: 'https://app.example.com', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => ({
          status: 503,
          headers: { get: () => null },
          text: async () => '',
          arrayBuffer: async () => new ArrayBuffer(0),
        })) as any,
      }),
    );
    assert.strictEqual(outcome.status, 'fail');
    assert.strictEqual(outcome.statusCode, 503);
  });

  it('passes a keyword probe when the body contains the keyword and fails when it does not', async function () {
    const body = 'the build is green and deployed';
    const pass = await runAppScan(
      { checkType: 'keyword', url: 'https://app.example.com', checkTarget: 'https://app.example.com', keyword: 'green', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => ({
          status: 200,
          headers: { get: () => null },
          text: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
        })) as any,
      }),
    );
    assert.strictEqual(pass.status, 'pass');

    const fail = await runAppScan(
      { checkType: 'keyword', url: 'https://app.example.com', checkTarget: 'https://app.example.com', keyword: 'red', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => ({
          status: 200,
          headers: { get: () => null },
          text: async () => body,
          arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
        })) as any,
      }),
    );
    assert.strictEqual(fail.status, 'fail');
    assert.strictEqual(fail.errorType, 'keyword_not_found');
  });

  it('refuses a private target before any connection is made', async function () {
    let fetchCalls = 0;
    const outcome = await runAppScan(
      { checkType: 'http', url: 'https://internal.example.com', checkTarget: 'http://169.254.169.254/latest/meta-data', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => {
          fetchCalls += 1;
          return { status: 200, headers: { get: () => null }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
        }) as any,
      }),
    );
    assert.strictEqual(outcome.status, 'error');
    assert.strictEqual(outcome.errorType, 'target_not_allowed');
    assert.strictEqual(fetchCalls, 0, 'no connection may be made to a private target');
  });

  it('re-validates redirect hops and refuses a redirect into the private network', async function () {
    let hop = 0;
    const outcome = await runAppScan(
      { checkType: 'http', url: 'https://app.example.com', checkTarget: 'https://app.example.com', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => {
          hop += 1;
          if (hop === 1) {
            return {
              status: 302,
              headers: { get: (name: string) => (name.toLowerCase() === 'location' ? 'http://127.0.0.1:8080/admin' : null) },
              text: async () => '',
              arrayBuffer: async () => new ArrayBuffer(0),
            };
          }
          throw new Error('the private hop must never be requested');
        }) as any,
      }),
    );
    assert.strictEqual(outcome.status, 'error');
    assert.strictEqual(outcome.errorType, 'redirect_not_allowed');
    assert.strictEqual(hop, 1);
  });

  it('classifies a timeout as an explicit error, never a fabricated pass', async function () {
    const outcome = await runAppScan(
      { checkType: 'http', url: 'https://app.example.com', checkTarget: 'https://app.example.com', checkTimeoutSec: 1 },
      stubDeps({
        fetchFn: (async () => {
          const err: any = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }) as any,
      }),
    );
    assert.strictEqual(outcome.status, 'error');
    assert.strictEqual(outcome.errorType, 'timeout');
  });

  it('refuses a credential-bearing URL before any connection is made', async function () {
    let fetchCalls = 0;
    const outcome = await runAppScan(
      { checkType: 'http', url: 'https://app.example.com', checkTarget: 'https://user:secret@app.example.com', checkTimeoutSec: 5 },
      stubDeps({
        fetchFn: (async () => {
          fetchCalls += 1;
          return { status: 200, headers: { get: () => null }, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
        }) as any,
      }),
    );
    assert.strictEqual(outcome.status, 'error');
    assert.strictEqual(outcome.errorType, 'invalid_target');
    assert.strictEqual(fetchCalls, 0);
  });

  it('runs a tcp probe through the injected connector', async function () {
    let connection: { host: string; port: number } | null = null;
    const outcome = await runAppScan(
      { checkType: 'tcp', url: 'https://app.example.com', checkTarget: 'api.example.com:443', checkTimeoutSec: 5 },
      stubDeps({
        connectTcp: async (host: string, port: number) => {
          connection = { host, port };
        },
      }),
    );
    assert.strictEqual(outcome.status, 'pass');
    assert.deepStrictEqual(connection, { host: 'api.example.com', port: 443 });
  });

  it('refuses a tcp probe at a private address', async function () {
    let attempts = 0;
    const outcome = await runAppScan(
      { checkType: 'tcp', url: 'https://app.example.com', checkTarget: '10.0.0.5:5432', checkTimeoutSec: 5 },
      stubDeps({
        connectTcp: async () => {
          attempts += 1;
        },
      }),
    );
    assert.strictEqual(outcome.status, 'error');
    assert.strictEqual(outcome.errorType, 'target_not_allowed');
    assert.strictEqual(attempts, 0);
  });
});