/**
 * AstrBot 风格本地记忆的契约测试。
 *
 * 六条契约：
 *   1. capture 后 recall 把命中前插到 userText，system/history 原样保留；
 *   2. 按 petId 隔离，另一只宠物查不到；
 *   3. 高相似事实合并成一条 active；
 *   4. 坏文件按空记忆处理，后续 capture 能重建；
 *   5. 并发 capture 串行落盘，不丢写；
 *   6. 超过容量按衰减分数淘汰，而不是按写入顺序。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CaptureTurn, ChatRequest, RecallRequest } from '../chat-memory-provider.ts';
import { createAstrBotMemory } from './astrbot.ts';

/** 临时目录 + 记忆文件路径；用例结束自行删目录。 */
async function tempFile(): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pet-astrbot-'));
  return { dir, file: join(dir, 'astrbot-memory.json') };
}

/** 一份可用的召回请求；用例只改 petId 与 userText。 */
function recallRequest(petId: string, userText: string): RecallRequest {
  const prepared: ChatRequest = {
    system: '你是桌宠',
    history: [{ role: 'user', content: '早', ts: 1 }],
    userText,
  };
  return {
    petId,
    userText,
    prepared,
    raw: {
      persona: '你是桌宠',
      now: 0,
      memes: [],
      actions: [],
      pet: { id: petId, name: petId, entry: 'main', display: 'both' },
    },
  };
}

/** 一轮写入；回复内容不参与长期记忆，随便给。 */
function captureTurn(petId: string, userText: string, ts = Date.now()): CaptureTurn {
  return { petId, userText, replyText: '好', ts };
}

/** 读整份记忆文件。 */
async function readOwners(file: string): Promise<Record<string, Array<Record<string, unknown>>>> {
  const parsed = JSON.parse(await readFile(file, 'utf8')) as {
    owners: Record<string, Array<Record<string, unknown>>>;
  };
  return parsed.owners;
}

describe('AstrBot 本地记忆', () => {
  test('capture 后 recall 注入证据块，system/history 原样保留', async () => {
    const { dir, file } = await tempFile();
    try {
      const memory = createAstrBotMemory({ file });
      await memory.capture?.(captureTurn('pet-1', '我喜欢吃红烧肉'));

      const out = await memory.recall?.(recallRequest('pet-1', '红烧肉怎么做'), new AbortController().signal);
      assert.ok(out);
      assert.match(out.userText, /红烧肉/);
      assert.match(out.userText, /长期记忆/);
      assert.equal(out.system, '你是桌宠');
      assert.deepEqual(out.history, [{ role: 'user', content: '早', ts: 1 }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('按 petId 隔离：另一只宠物查不到', async () => {
    const { dir, file } = await tempFile();
    try {
      const memory = createAstrBotMemory({ file });
      await memory.capture?.(captureTurn('pet-1', '我喜欢吃红烧肉'));

      const out = await memory.recall?.(recallRequest('pet-2', '红烧肉怎么做'), new AbortController().signal);
      assert.equal(out, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('高相似事实合并成一条 active', async () => {
    const { dir, file } = await tempFile();
    try {
      const memory = createAstrBotMemory({ file });
      await memory.capture?.(captureTurn('pet-1', '我喜欢吃红烧肉'));
      await memory.capture?.(captureTurn('pet-1', '我喜欢吃红烧肉，尤其是甜的'));

      const facts = (await readOwners(file))['pet-1'] ?? [];
      assert.equal(facts.filter((fact) => fact.active === true).length, 1);
      assert.equal(facts[0]?.retrievalCount, 2, '合并时基条目的检索次数 +1');
      assert.match(String(facts[0]?.fact), /红烧肉/);
      assert.match(String(facts[0]?.fact), /甜的/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('坏文件按空记忆处理，后续 capture 能重建', async () => {
    const { dir, file } = await tempFile();
    try {
      await writeFile(file, '{not json', 'utf8');
      const memory = createAstrBotMemory({ file });
      assert.equal(
        await memory.recall?.(recallRequest('pet-1', '红烧肉怎么做'), new AbortController().signal),
        undefined,
      );

      await memory.capture?.(captureTurn('pet-1', '我喜欢吃红烧肉'));
      const out = await memory.recall?.(recallRequest('pet-1', '红烧肉怎么做'), new AbortController().signal);
      assert.ok(out);
      assert.match(out.userText, /红烧肉/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('并发 capture 不丢写', async () => {
    const { dir, file } = await tempFile();
    try {
      const memory = createAstrBotMemory({ file });
      const capture = memory.capture;
      assert.ok(capture);
      await Promise.all([
        capture.call(memory, captureTurn('pet-1', '今天天气很好')),
        capture.call(memory, captureTurn('pet-1', '晚饭吃面条')),
        capture.call(memory, captureTurn('pet-1', '周末去爬山')),
      ]);

      const facts = (await readOwners(file))['pet-1'] ?? [];
      assert.equal(facts.length, 3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('容量淘汰按衰减分数，不按写入顺序', async () => {
    const { dir, file } = await tempFile();
    try {
      const now = Date.now();
      const fresh = Array.from({ length: 199 }, (_, i) => ({
        id: 'f' + i,
        fact: '新鲜事实' + i,
        type: 'fact',
        createdAt: now,
        lastRetrievalAt: now,
        retrievalCount: 100,
        active: true,
      }));
      // 最旧的一条放在数组末尾：按写入顺序淘汰会删 f0，按衰减分数才会删它。
      const stale = {
        id: 'stale',
        fact: '很久以前的旧事',
        type: 'fact',
        createdAt: 0,
        lastRetrievalAt: 0,
        retrievalCount: 1,
        active: true,
      };
      await writeFile(file, JSON.stringify({ version: 1, owners: { 'pet-1': [...fresh, stale] } }), 'utf8');

      const memory = createAstrBotMemory({ file });
      await memory.capture?.(captureTurn('pet-1', '今天新记下的一件事'));

      const facts = (await readOwners(file))['pet-1'] ?? [];
      assert.equal(facts.length, 200);
      assert.equal(facts.some((fact) => fact.id === 'stale'), false, '最旧的记忆应先被淘汰');
      assert.equal(facts.some((fact) => fact.fact === '今天新记下的一件事'), true, '新事实要留下');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
