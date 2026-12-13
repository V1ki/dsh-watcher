import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../../../../scripts/replay-wechat-eval.ts', import.meta.url));

interface Result {
  id: string;
  action: string;
  path: string;
  calls: number;
  persistentTurns: number;
}

test('offline replay exercises batch skips, stateless decisions, native turns and memo delivery in draft mode', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, '--mode=mock', '--json']);
  const report = JSON.parse(stdout);
  assert.equal(report.totalCases, 12);
  assert.equal(report.passedCases, report.totalCases);
  assert.equal(report.silenceAccuracy, 1);
  assert.ok(report.l1CharsGroup > 0 && report.l1CharsGroup <= 1800);
  assert.ok(report.l1CharsDm > 0 && report.l1CharsDm <= 1800);
  const rows = new Map<string, Result>(report.results.map((r: Result) => [r.id, r]));
  for (const id of ['other-recipient', 'unasked-image', 'quote-member-image']) {
    assert.equal(rows.get(id)?.path, 'batch');
    assert.equal(rows.get(id)?.calls, 0);
    assert.equal(rows.get(id)?.persistentTurns, 0);
  }
  for (const id of ['quote-member-ask-bot', 'quote-bot-question']) {
    assert.equal(rows.get(id)?.path, 'session->audit');
    assert.equal(rows.get(id)?.action, 'reply');
    assert.equal(rows.get(id)?.persistentTurns, 1);
  }
  for (const id of ['two-friends', 'closing']) {
    assert.equal(rows.get(id)?.path, 'gate');
    assert.equal(rows.get(id)?.calls, 1);
    assert.equal(rows.get(id)?.persistentTurns, 0);
  }
  assert.equal(rows.get('open-topic')?.path, 'gate->session->audit');
  assert.equal(rows.get('open-topic')?.calls, 3);
  assert.equal(rows.get('open-topic')?.persistentTurns, 1);
  assert.equal(rows.get('reminder')?.path, 'session');
  assert.equal(rows.get('reminder')?.action, 'reply');
});

test('live replay uses the actual session prompt and never includes the answer key in the network request', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-live-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cases.md');
  const entry = {
    id: 'live', room: 'peer', category: 'plain-language', expect: 'reply',
    messages: [{ sender: 'peer', text: '请读一下我的消息' }],
    mock: 'SECRET_REFERENCE_OUTPUT',
  };
  writeFileSync(path, ['# 回放', '```json', JSON.stringify([entry]), '```'].join('\n'));
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    bodies.push(body);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: 'test',
      choices: [{ message: { content: '{"action":"reply","text":"听见啦。"}' } }],
    }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, '--mode=live', '--model=test', '--fixtures=' + path, '--json',
  ], { env: { ...process.env, DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + address.port, DEEPSEEK_API_KEY: 'test' } });
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!, /请读一下我的消息/);
  assert.doesNotMatch(bodies[0]!, /SECRET_REFERENCE_OUTPUT/);
  const report = JSON.parse(stdout);
  assert.equal(report.returnedModel, 'test');
  assert.equal(report.passedCases, 1);
  assert.equal(report.results[0].text, '听见啦。');
});

test('family replay distinguishes an interrupted aside from a reaction to a confirmed reply', async () => {
  const fixtures = fileURLToPath(new URL('../../test/fixtures/wechat-family-replay.json', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [
    cli, '--mode=mock', '--json', '--fixtures=' + fixtures,
  ]);
  const result = JSON.parse(stdout);
  const rows = new Map<string, Result>(result.results.map((r: Result) => [r.id, r]));
  assert.equal(rows.get('family-clarification')?.path, 'gate');
  assert.equal(rows.get('family-clarification')?.action, 'ignore');
  assert.match(rows.get('family-correction')!.path, /^gate->session/);
  assert.equal(rows.get('family-correction')?.action, 'reply');
  assert.equal(result.passedCases, result.totalCases);
});
