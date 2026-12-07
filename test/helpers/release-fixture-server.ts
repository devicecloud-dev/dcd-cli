import { readFileSync } from 'node:fs';
import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A stand-in for get.devicecloud.dev that serves the signed test releases in
 * test/fixtures/release-signature/ (see generate.mjs there):
 *
 *   GET /latest.json[?channel=beta]     { version }
 *   GET /download/<version>/<file>      a file of the release mapped to <version>
 *
 * Each test maps versions to a fixture directory, and can drop, alter or
 * replace any file of that release to play a tampered or half-published one.
 */
export const RELEASE_FIXTURES = fileURLToPath(new URL('../fixtures/release-signature/', import.meta.url));

export interface FixtureRelease {
  /** Which signed fixture release to serve. */
  dir: 'beta' | 'stable';
  /** Files that answer 404. */
  omit?: string[];
  /** Replacement contents for a file. */
  replace?: Record<string, Buffer | string>;
  /** Files served with their first byte flipped. */
  tamper?: string[];
}

export interface FixtureServer {
  close(): Promise<void>;
  latest: { beta: null | string; stable: null | string };
  releases: Map<string, FixtureRelease>;
  /** Every path requested, in order. */
  requests: string[];
  url: string;
}

export function readFixture(dir: 'beta' | 'stable', file: string): Buffer {
  return readFileSync(path.join(RELEASE_FIXTURES, dir, file));
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const releases = new Map<string, FixtureRelease>();
  const latest: FixtureServer['latest'] = { beta: null, stable: null };
  const requests: string[] = [];

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture');
    requests.push(url.pathname);
    if (url.pathname === '/latest.json') {
      const channel = url.searchParams.get('channel') === 'beta' ? 'beta' : 'stable';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ channel, version: latest[channel] }));
      return;
    }
    const match = url.pathname.match(/^\/download\/v?([^/]+)\/([^/]+)$/);
    const release = match ? releases.get(match[1]) : undefined;
    if (!match || !release || release.omit?.includes(match[2])) {
      res.statusCode = 404;
      res.end('Not Found');
      return;
    }
    const file = match[2];
    let body: Buffer;
    if (release.replace && file in release.replace) {
      body = Buffer.from(release.replace[file]);
    } else {
      try {
        body = readFixture(release.dir, file);
      } catch {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
    }
    if (release.tamper?.includes(file)) {
      body = Buffer.from(body);
      body[0] ^= 1;
    }
    res.setHeader('content-type', 'application/octet-stream');
    res.end(body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    latest,
    releases,
    requests,
    url: `http://127.0.0.1:${port}`,
  };
}
