import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { routeFromContainer } from '../src/utils/container.js';

function inContainer(sites: string[], argv: string[]): { argv: string[]; dir: string } {
  const start = process.cwd();
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'worklog-')));
  for (const site of sites) {
    mkdirSync(path.join(root, site, '.git'), { recursive: true });
    writeFileSync(path.join(root, site, 'worklog.config.json'), '{}');
  }
  process.chdir(root);
  try {
    const out = routeFromContainer(['node', 'worklog', ...argv]);
    return { argv: out.slice(2), dir: path.relative(root, process.cwd()) };
  } finally {
    process.chdir(start);
    rmSync(root, { recursive: true, force: true });
  }
}

test('a path picks its repository and loses the prefix', () => {
  assert.deepEqual(inContainer(['shop', 'blog'], ['verify', 'shop/a.cgi']), { argv: ['verify', 'a.cgi'], dir: 'shop' });
});

test('the name after --server is never read as a site folder', () => {
  const routed = inContainer(['shop', 'staging'], ['verify', 'shop/a.cgi', '--server', 'staging']);
  assert.deepEqual(routed, { argv: ['verify', 'a.cgi', '--server', 'staging'], dir: 'shop' });
});

test('sftp servers covers every repository', () => {
  assert.deepEqual(inContainer(['shop', 'blog'], ['sftp', 'servers']).argv, ['sftp', 'servers', '--all']);
});
