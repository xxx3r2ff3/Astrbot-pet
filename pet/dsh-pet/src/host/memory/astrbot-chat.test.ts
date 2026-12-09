/**
 * AstrBot OpenAPI 对话实现的契约测试。
 *
 * 覆盖：SSE 分帧拼接、配置缺失、AstrBot 错误帧、HTTP 失败。
 * 用本机 HTTP 替身，不连真实 AstrBot。
 */
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ChatGenerateInput } from '../chat.ts';
import { createAstrBotChat } from './astrbot-chat.ts';

/** 一次被记下的请求。 */
interface Recorded {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

/** 替身的答复。 */
interface Reply {
  readonly status?: number;
  readonly body: string;
}

/** 本机替身服务。 */
interface Stub {
  readonly endpoint: string;
  readonly requests: Recorded[];
  close(): Promise<void>;
}

/** 起一个本机替身：记录请求体与鉴权头，按 handler 返回固定响应。 */
async function startStub(handler: (request: Recorded) => Reply): Promise<Stub> {
  const requests: Recorded[] = [];
  const server = createServer((incoming, outgoing) => {
    let raw = '';
    incoming.on('data', (chunk) => {
      raw += String(chunk);
    });
    incoming.on('end', () => {
      const recorded: Recorded = { headers: incoming.headers, body: raw };
      requests.push(recorded);
      const reply = handler(recorded);
      outgoing.writeHead(reply.status ?? 200, { 'content-type': 'text/event-stream' });
      outgoing.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    endpoint: 'http://127.0.0.1:' + port + '/api/v1/chat',
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** 一次生成的输入；只关心 userText，其余给最小合法值。 */
function generateInput(userText = '你好'): ChatGenerateInput {
  return {
    ctx: {
      agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test-model' }) },
    },
    system: '你是桌宠',
    history: [],
    userText,
    pool: [],
    actions: [],
  };
}

/** 临时目录 + 配置路径；contents 给了就写入。 */
async function tempConfig(contents?: unknown): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pet-astrbot-chat-'));
  const file = join(dir, 'astrbot-openapi.json');
  if (contents !== undefined) await writeFile(file, JSON.stringify(contents), 'utf8');
  return { dir, file };
}

/** 环境变量清理：测试期间不能受本机 ASTRBOT_* 影响。 */
const ENV_KEYS = [
  'ASTRBOT_API_KEY',
  'ASTRBOT_OPENAPI_URL',
  'ASTRBOT_OPENAPI_USERNAME',
  'ASTRBOT_OPENAPI_SESSION',
] as const;
let restoreEnv: () => void = () => {};

beforeEach(() => {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  restoreEnv = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
});

afterEach(() => restoreEnv());

describe('AstrBot OpenAPI 对话', () => {
  test('SSE 的 plain 帧按顺序拼接，请求带 Bearer 与稳定会话', async () => {
    const stub = await startStub(
      (): Reply => ({
        body:
          'data: {"type":"session_id","data":null,"session_id":"s1"}\n\n' +
          'data: {"type":"plain","data":"你好"}\n\n' +
          'data: {"type":"plain","data":"呀"}\n\n' +
          'data: {"type":"end","data":""}\n\n',
      }),
    );
    const { dir, file } = await tempConfig({
      endpoint: stub.endpoint,
      apiKey: 'abk_test',
      username: 'dsh-pet',
      sessionId: 's1',
    });
    try {
      const provider = createAstrBotChat({ file });
      const generate = provider.generate;
      assert.ok(generate);
      const result = await generate.call(provider, generateInput('嗨'), new AbortController().signal);
      assert.deepEqual(result, { ok: true, text: '你好呀' });

      assert.equal(stub.requests[0]?.headers.authorization, 'Bearer abk_test');
      assert.deepEqual(JSON.parse(stub.requests[0]?.body ?? 'null'), {
        message: '嗨',
        username: 'dsh-pet',
        session_id: 's1',
        enable_streaming: true,
      });
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('没有配置文件也没有环境变量 → provider-missing', async () => {
    const { dir, file } = await tempConfig();
    try {
      const provider = createAstrBotChat({ file });
      const generate = provider.generate;
      assert.ok(generate);
      const result = await generate.call(provider, generateInput(), new AbortController().signal);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.reason, 'provider-missing');
      assert.match(result.message ?? '', /apiKey/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('AstrBot 的 error 帧 → generate-error，带上对方文案', async () => {
    const stub = await startStub(
      (): Reply => ({ body: 'data: {"type":"error","data":{"code":"boom","message":"模型不可用"}}\n\n' }),
    );
    const { dir, file } = await tempConfig({ endpoint: stub.endpoint, apiKey: 'abk_test' });
    try {
      const provider = createAstrBotChat({ file });
      const generate = provider.generate;
      assert.ok(generate);
      const result = await generate.call(provider, generateInput(), new AbortController().signal);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.reason, 'generate-error');
      assert.equal(result.message, '模型不可用');
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('HTTP 401 → generate-error，不把响应体当成功', async () => {
    const stub = await startStub((): Reply => ({ status: 401, body: 'invalid api key' }));
    const { dir, file } = await tempConfig({ endpoint: stub.endpoint, apiKey: 'abk_bad' });
    try {
      const provider = createAstrBotChat({ file });
      const generate = provider.generate;
      assert.ok(generate);
      const result = await generate.call(provider, generateInput(), new AbortController().signal);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.reason, 'generate-error');
      assert.match(result.message ?? '', /401/);
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('HTTP 200 的 error 信封 → generate-error', async () => {
    const stub = await startStub(
      (): Reply => ({ body: JSON.stringify({ status: 'error', message: '没有权限' }) }),
    );
    const { dir, file } = await tempConfig({ endpoint: stub.endpoint, apiKey: 'abk_test' });
    try {
      const provider = createAstrBotChat({ file });
      const generate = provider.generate;
      assert.ok(generate);
      const result = await generate.call(provider, generateInput(), new AbortController().signal);
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.reason, 'generate-error');
      assert.equal(result.message, '没有权限');
    } finally {
      await stub.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
