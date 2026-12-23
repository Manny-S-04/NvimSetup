// Providers: Ollama and OpenAI-compatible servers, API keys, fallback order, FIM formats.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { tempFixture, fakeOllama } from './helpers.mjs';
import { loadConfig } from '../src/config.mjs';
import { resolveProvider, pickModel, fimFamily, stripThinking, forgetReachability, FIM } from '../src/providers.mjs';
import { chat } from '../src/llm.mjs';
import { complete } from '../src/complete.mjs';
import { startServer } from '../src/server.mjs';

// A minimal OpenAI-compatible server: /models, streamed /chat/completions, /completions. Records requests.
async function fakeOpenAI({ key = null, chatReply = 'ok', completion = 'x' } = {}) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      requests.push({ url: req.url, auth: req.headers.authorization || null, body: body ? JSON.parse(body) : null });
      if (key && req.headers.authorization !== `Bearer ${key}`) { res.statusCode = 401; res.end('{"error":"bad key"}'); return; }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/models') { res.end(JSON.stringify({ data: [{ id: 'big-model' }] })); return; }
      if (req.url === '/v1/completions') { res.end(JSON.stringify({ choices: [{ text: completion }] })); return; }
      if (req.url === '/v1/chat/completions') {
        res.setHeader('content-type', 'text/event-stream');
        const half = Math.floor(chatReply.length / 2);
        for (const part of [chatReply.slice(0, half), chatReply.slice(half)]) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/v1`, requests, close: () => srv.close() };
}

const svcText = 'class Svc\n{\n    private readonly IAccountRepository _accounts;\n    public Svc(IAccountRepository accounts)\n    {\n        \n    }\n}\n';

test('providers: OpenAI-compatible chat streams, sends the API key from the env var, strips <think>', async () => {
  tempFixture();
  const llm = await fakeOpenAI({ key: 's3cret', chatReply: '<think>pondering</think>```cs\nreturn 1;\n```' });
  process.env.TEST_LLM_KEY = 's3cret';
  try {
    const cfg = loadConfig(null, { providers: { work: { type: 'openai', url: llm.url, model: 'big-model', apiKeyEnv: 'TEST_LLM_KEY' } }, provider: 'work' });
    const out = await chat(cfg, [{ role: 'user', content: 'hi' }]);
    assert.equal(out.content, '```cs\nreturn 1;\n```');
    assert.equal(out.provider, 'work');
    assert.equal(out.outputTokens, 5);
    assert.equal(llm.requests[0].auth, 'Bearer s3cret');
    assert.equal(llm.requests[0].body.model, 'big-model');
  } finally { llm.close(); delete process.env.TEST_LLM_KEY; }
});

test('providers: wrong key gives a readable error naming the env var', async () => {
  tempFixture();
  const llm = await fakeOpenAI({ key: 'right' });
  process.env.TEST_LLM_KEY = 'wrong';
  try {
    const cfg = loadConfig(null, { providers: { work: { type: 'openai', url: llm.url, model: 'm', apiKeyEnv: 'TEST_LLM_KEY' } }, provider: 'work' });
    await assert.rejects(chat(cfg, [{ role: 'user', content: 'hi' }]), /HTTP 401 \(check TEST_LLM_KEY\)/);
  } finally { llm.close(); delete process.env.TEST_LLM_KEY; }
});

test('providers: a list falls through to the first reachable provider (office -> home)', async () => {
  tempFixture();
  forgetReachability();
  const home = await fakeOllama(['```cs\nreturn 2;\n```']);
  try {
    const cfg = loadConfig(null, {
      providers: { work: { type: 'ollama', url: 'http://127.0.0.1:9', model: 'deepseek-coder-v2' }, home: { type: 'ollama', url: home.url, model: 'fake' } },
      provider: ['work', 'home'],
    });
    const p = await resolveProvider(cfg, 'chat');
    assert.equal(p.name, 'home');
    const out = await chat(cfg, [{ role: 'user', content: 'hi' }]);
    assert.equal(out.provider, 'home');
  } finally { home.close(); }
});

test('providers: env var overrides the configured provider; --model overrides the provider model', async () => {
  tempFixture();
  const cfg = loadConfig(null, { providers: { a: { url: 'http://x', model: 'ma' }, b: { url: 'http://y', model: 'mb', completeModel: 'small' } }, provider: 'a' });
  process.env.PAIR_PROVIDER = 'b';
  try {
    assert.equal((await resolveProvider(cfg, 'chat')).name, 'b');
    assert.equal((await resolveProvider(cfg, 'complete')).model, 'small');
    const withModel = loadConfig(null, { ...cfg, _overrides: undefined, model: 'forced' });
    assert.equal((await resolveProvider(withModel, 'chat')).model, 'forced');
  } finally { delete process.env.PAIR_PROVIDER; }
  await assert.rejects(resolveProvider(loadConfig(null, { providers: { a: { url: 'u' } }, provider: 'nope' })), /unknown provider nope/);
});

test('providers: FIM family is picked from the model name', () => {
  assert.equal(fimFamily({ type: 'ollama' }, 'qwen2.5-coder:7b'), 'qwen');
  assert.equal(fimFamily({ type: 'ollama' }, 'deepseek-coder-v2:16b'), 'deepseek');
  assert.equal(fimFamily({ type: 'openai' }, 'bigcode/starcoder2-15b'), 'starcoder');
  assert.equal(fimFamily({ type: 'ollama' }, 'deepseek-r1:32b'), 'native');
  assert.equal(fimFamily({ type: 'openai' }, 'some-chat-model'), null);
  assert.equal(fimFamily({ type: 'openai', fim: 'deepseek' }, 'whatever'), 'deepseek');
  assert.equal(FIM.deepseek.build({ prefix: 'a', suffix: 'b' }), '<｜fim▁begin｜>a<｜fim▁hole｜>b<｜fim▁end｜>');
  assert.equal(stripThinking('<think>x\ny</think>\nanswer'), 'answer');
});

test('ghost text: OpenAI-compatible /completions with the DeepSeek FIM format', async () => {
  const dir = tempFixture();
  const llm = await fakeOpenAI({ completion: '_accounts = accounts;\n    }' });
  try {
    const cfg = loadConfig(dir, { providers: { work: { type: 'openai', url: llm.url, model: 'deepseek-coder-v2-lite' } }, completeProvider: 'work' });
    const out = await complete(cfg, { root: dir, file: path.join(dir, 'src/Svc.cs'), text: svcText, line: 5, col: 8 });
    assert.equal(out.text, '_accounts = accounts;');
    const req = llm.requests.find(r => r.url === '/v1/completions').body;
    assert.match(req.prompt, /^<｜fim▁begin｜>[\s\S]*<｜fim▁hole｜>[\s\S]*<｜fim▁end｜>$/);
    assert.equal(req.temperature, 0);
  } finally { llm.close(); }
});

test('ghost text: unknown model on Ollama uses its native suffix support', async () => {
  const dir = tempFixture();
  const llm = await fakeOllama(['_accounts = accounts;']);
  try {
    const cfg = loadConfig(dir, { providers: { work: { type: 'ollama', url: llm.url, model: 'deepseek-r1:32b' } }, completeProvider: 'work' });
    const out = await complete(cfg, { root: dir, file: path.join(dir, 'src/Svc.cs'), text: svcText, line: 5, col: 8 });
    assert.equal(out.text, '_accounts = accounts;');
    assert.equal(llm.requests[0].raw, undefined);
    assert.equal(typeof llm.requests[0].suffix, 'string');
  } finally { llm.close(); }
});

test('ghost text: an OpenAI-compatible chat model with no known FIM format explains what to set', async () => {
  const dir = tempFixture();
  const cfg = loadConfig(dir, { providers: { work: { type: 'openai', url: 'http://127.0.0.1:9/v1', model: 'gpt-something' } }, completeProvider: 'work' });
  await assert.rejects(complete(cfg, { root: dir, file: path.join(dir, 'src/Svc.cs'), text: svcText, line: 5, col: 8 }), /set "fim" for that provider/);
});

test('server: GET /providers lists every provider with reachability', async () => {
  const dir = tempFixture();
  const fs = await import('node:fs');
  const home = await fakeOllama(['x']);
  fs.mkdirSync(process.env.PAIR_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.PAIR_HOME, 'config.json'), JSON.stringify({
    providers: { work: { type: 'openai', url: 'http://127.0.0.1:9/v1', model: 'm' }, home: { type: 'ollama', url: home.url, model: 'fake' } },
    provider: ['work', 'home'], completeProvider: 'home',
  }));
  const port = 18000 + Math.floor(Math.random() * 1000);
  const srv = await startServer({ port });
  try {
    const data = await (await fetch(`http://127.0.0.1:${port}/providers`)).json();
    assert.deepEqual(data.provider, ['work', 'home']);
    const byName = Object.fromEntries(data.providers.map(p => [p.name, p]));
    assert.equal(byName.work.ok, false);
    assert.equal(byName.home.ok, true);
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.provider, 'home');
  } finally { srv.close(); home.close(); void dir; }
});

test('providers: a missing model falls back to an installed one (jobs: biggest coder, ghost text: smallest)', () => {
  const installed = [
    { name: 'qwen3-coder:30b', size: 18e9 }, { name: 'qwen3.5:9b', size: 6.6e9 },
    { name: 'qwen2.5-coder:1.5b', size: 1e9 }, { name: 'nomic-embed-text:latest', size: 2.7e8 },
  ];
  assert.equal(pickModel('qwen3.5:9b', installed, 'chat'), 'qwen3.5:9b');            // installed: used as is
  assert.equal(pickModel('qwen2.5-coder:7b', installed, 'chat'), 'qwen3-coder:30b');    // missing: biggest coder
  assert.equal(pickModel('llama3:8b', installed, 'chat'), 'qwen3-coder:30b');           // else biggest coder
  assert.equal(pickModel('llama3:8b', installed, 'complete'), 'qwen2.5-coder:1.5b');    // ghost text: smallest coder
  const yours = [{ name: 'qwen3-coder:30b', size: 18e9 }, { name: 'qwen3.5:9b', size: 6.6e9 }];
  assert.equal(pickModel('qwen2.5-coder:7b', yours, 'complete'), null);                 // ghost text: never a 30B
  assert.equal(pickModel('qwen2.5-coder:7b', yours, 'chat'), 'qwen3-coder:30b');
  assert.equal(pickModel('qwen3-coder:30b', yours, 'complete'), 'qwen3-coder:30b');     // explicitly chosen: respected
  assert.equal(pickModel('x', [{ name: 'qwen3.5:9b', size: 1 }], 'chat'), 'qwen3.5:9b'); // no coder: anything
  assert.equal(pickModel('x', [{ name: 'nomic-embed-text', size: 1 }], 'chat'), null);   // never an embedding model
  assert.equal(pickModel('m', [{ name: 'm:latest', size: 1 }], 'chat'), 'm');
});
