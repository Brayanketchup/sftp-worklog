import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, listServers, resolveServer, type WorklogConfig } from '../src/config/config.js';
import { classifyServerCopy } from '../src/commands/sftp.js';

const server = (host: string) => ({ host, username: 'deploy' });
const cfg = (extra: Partial<WorklogConfig>): WorklogConfig => ({ ...DEFAULT_CONFIG, ...extra });
const two = { production: server('a.example.com'), staging: server('b.example.com') };

test('a single server is the default without saying so', () => {
  assert.equal(resolveServer(cfg({ sftp: server('a.example.com') }), undefined, 'site', '/r').config.host, 'a.example.com');
});

test('--server picks by name, in any case', () => {
  const picked = resolveServer(cfg({ servers: two, defaultServer: 'production' }), 'STAGING', 'site', '/r');
  assert.equal(picked.config.host, 'b.example.com');
  assert.equal(picked.isDefault, false);
});

test('several servers and no default: refuse to guess', () => {
  assert.throws(() => resolveServer(cfg({ servers: two }), undefined, 'site', '/r'), /none is the default/);
});

test('an unknown name, a wrong default and no server are errors', () => {
  assert.throws(() => resolveServer(cfg({ servers: two }), 'other', 'site', '/r'), /no server named/);
  assert.throws(() => resolveServer(cfg({ servers: two, defaultServer: 'x' }), undefined, 'site', '/r'), /not one of its servers/);
  assert.throws(() => resolveServer(cfg({}), undefined, 'site', '/r'), /no SFTP server configured/);
});

test('the older sftp block counts as one more server', () => {
  const names = listServers(cfg({ servers: two, sftp: { ...server('c.example.com'), name: 'old' } })).map((s) => s.name);
  assert.deepEqual(names, ['production', 'staging', 'old']);
});

test('a server copy is safe to replace only when it is a version we hold', () => {
  assert.equal(classifyServerCopy('h1', ['h1', 'h0'], null, 'main').status, 'not-uploaded');
  assert.equal(classifyServerCopy('h0', ['h1', 'h0'], null, 'main').status, 'not-uploaded');
  assert.equal(classifyServerCopy('live', ['h1'], 'live', 'main').status, 'live-not-merged');
  assert.equal(classifyServerCopy('other', ['h1'], 'live', 'main').status, 'server-changed');
});
