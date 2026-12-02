import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runCli } from '../../bin/cli.mjs';
import { startServer } from '../../src/node/server.mjs';

test('serve exposes exact allowlisted assets through GET and HEAD on loopback', async t => {
  const { server, url, opened } = await startServer({ launch: () => assert.fail('unexpected browser launch') });
  t.after(() => server.close());
  assert.equal(server.address().address, '127.0.0.1');
  assert.equal(opened, false);
  const home = await fetch(url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-security-policy'), /worker-src 'self'/);
  const markup = await home.text();
  assert.match(markup, /Try your own input/);
  const [, stylesheet] = markup.match(/<link rel="stylesheet" href="([^"]+)"/);
  const entryStyles = await fetch(new URL(stylesheet, url), { method: 'HEAD' });
  assert.equal(entryStyles.status, 200);
  assert.match(entryStyles.headers.get('content-type'), /^text\/css/);
  const css = await fetch(url + 'workbench/styles.css', { method: 'HEAD' });
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.equal(await css.text(), '');
  for (const route of ['package.json', 'capture/queue.sqlite', 'workbench/%2e%2e/cli.mjs', 'workbench/view.mjs?file=../../cli.mjs']) {
    assert.equal((await fetch(url + route)).status, 404);
  }
  assert.equal((await fetch(url, { method: 'POST', body: 'data' })).status, 405);
});

test('demo advertises a usable URL even if launch fails and serves a digest-bound SQLite capture', async t => {
  let out = '';
  let err = '';
  let running;
  const code = await runCli(['demo'], {
    stdout: { write: text => out += text }, stderr: { write: text => err += text },
    serve: async options => {
      running = await startServer({ ...options, launch(url) {
        assert.ok(out.includes(url));
        throw new Error('unavailable');
      } });
      return running;
    },
  });
  t.after(() => running?.server.close());
  assert.equal(code, 0);
  const { url } = running;
  assert.match(url, /#demo$/);
  assert.match(err, /Browser launch unavailable/);
  assert.equal((await fetch(url)).status, 200);
  const base = new URL('/capture/', url);
  const manifest = await (await fetch(new URL('queue.json', base))).json();
  for (const [name, digest] of [['queue.sqlite', manifest.manifest.databaseSha256], ['queue.sqlite-wal', manifest.manifest.walSha256]]) {
    const response = await fetch(new URL(name, base));
    assert.equal(response.status, 200);
    assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), digest);
  }
});
