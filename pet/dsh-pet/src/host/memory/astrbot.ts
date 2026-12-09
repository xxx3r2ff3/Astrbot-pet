/**
 * 内置长期记忆实现：AstrBot agentic memory 的本地简化版。
 *
 * 保留事实存储、相似合并、Hebbian 强化、衰减排序与召回注入；
 * 去掉 SQLite/FAISS/embedding provider、LLM 工具调用与 WebUI。
 * 用 JSON + 字符二元组相似度，零原生依赖、零额外模型调用。
 * 写入存原始用户消息而不是 LLM 抽取的事实：省掉每轮一次模型调用；后续可加 extract 回调替换。
 *
 * 参考 AstrBot commit `944b81ce0` 的 `astrbot/core/memory/`（该模块未进 master）。
 *
 * 与 AstrBot 的对应关系：
 * - `MemoryChunk` → {@link MemoryFact}
 * - `MemoryDatabase` → `readStore` / `save`
 * - `MemoryManager.add_memory` → `capture`
 * - `MemoryManager.query_memory` → `recall`
 *
 * 必须始终成立：按 `petId` 隔离；召回失败或不命中都不介入本轮对话；
 * 写盘失败只记日志，不影响已经返回的回复。
 * @module dsh-pet/src/host/memory/astrbot
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  registerChatMemoryProvider,
  resolveChatMemoryProvider,
  type CaptureTurn,
  type ChatMemoryProvider,
  type ChatRequest,
  type RecallRequest,
} from '../chat-memory-provider.ts';
import { defaultLog } from '../log-file.ts';
import { ASTRBOT_MEMORY_ID } from '../../shared/memory.ts';

/** 记忆类型；权重与 AstrBot 的 `MEMORY_TYPE_IMPORTANCE` 一致。 */
type MemoryType = 'persona' | 'fact' | 'ephemeral';

/** 一条长期记忆；字段与 AstrBot 的 `MemoryChunk` 对齐。 */
interface MemoryFact {
  /** 稳定标识，合并与淘汰按它定位。 */
  id: string;
  /** 事实正文（用户侧信息）。 */
  fact: string;
  /** 类型；只影响衰减权重。 */
  type: MemoryType;
  /** 写入时刻（毫秒）。 */
  createdAt: number;
  /** 上次被召回的时刻（毫秒）。 */
  lastRetrievalAt: number;
  /** 被召回或被 Hebbian 强化的次数。 */
  retrievalCount: number;
  /** 是否活跃；合并后旧条目置 false。 */
  active: boolean;
}

/** 记忆文件：一只宠物一个数组。 */
type Owners = Record<string, MemoryFact[]>;

/** 类型权重：设定 > 事实 > 琐事。 */
const IMPORTANCE: Record<MemoryType, number> = { persona: 1.3, fact: 1.0, ephemeral: 0.8 };
/** 相似合并阈值：原 0.85，字符二元组比 embedding 更粗，下调一档。 */
const MERGE_THRESHOLD = 0.8;
/** Hebbian 强化阈值：原 0.70，同样下调。 */
const HEBB_THRESHOLD = 0.65;
/** 低于此相似度视为不相关，不进入召回。 */
const RECALL_MIN_SIMILARITY = 0.1;
/** 每次最多注入几条事实。 */
const RECALL_LIMIT = 5;
/** 每只宠物最多保留多少条活跃事实；超出按衰减分数淘汰。 */
const MAX_FACTS_PER_PET = 200;
/** 单条事实的字符上限；合并超限时保留首尾。 */
const MAX_FACT_CHARS = 400;
/** 证据块字符上限；超了截断，避免把上下文撑爆。 */
const EVIDENCE_LIMIT = 2_000;
/** 召回超时（ms）：纯本地读写，2 秒足够。 */
const RECALL_TIMEOUT_MS = 2_000;
/** 证据块表头：明确告诉模型这是检索到的旧信息，冲突时以用户当次输入为准。 */
const EVIDENCE_HEADER = '以下是从长期记忆里检索到的相关信息，供你参考；与用户这次说的话冲突时，以用户为准：';
/** 证据块里的类型标签。 */
const TYPE_LABEL: Record<MemoryType, string> = { persona: '设定', fact: '事实', ephemeral: '琐事' };

/** 装配期注入的依赖。 */
export interface AstrBotMemoryDeps {
  /** 落盘路径，通常是 `<userRoot>/astrbot-memory.json`。 */
  readonly file: string;
}

/**
 * 造 AstrBot 风格本地记忆实现。
 *
 * 内部只有一份缓存与一条写队列：缓存按宠物分组，写队列保证 read-modify-write 不交错。
 * 文件不存在或无法解析时按空记忆处理；解析失败只记一行日志，不改写源文件。
 *
 * @param deps - 落盘路径。
 * @returns 注册表认得的内置实现。
 */
export function createAstrBotMemory(deps: AstrBotMemoryDeps): ChatMemoryProvider {
  let cache: Owners | undefined;
  let loading: Promise<Owners> | undefined;
  let queue: Promise<void> = Promise.resolve();

  /** 读一次文件并缓存；后续召回都走内存，避免每轮读盘。 */
  const load = (): Promise<Owners> => {
    if (cache !== undefined) return Promise.resolve(cache);
    if (loading === undefined) loading = readStore(deps.file).then((owners) => (cache = owners));
    return loading;
  };

  /** 把写操作排进串行队列；前一个失败不阻断后一个。 */
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /** 直接写整份文件；目录不存在时先建。 */
  const save = async (owners: Owners): Promise<void> => {
    await mkdir(dirname(deps.file), { recursive: true });
    await writeFile(deps.file, JSON.stringify({ version: 1, owners }, null, 2), 'utf8');
  };

  const recall = async (req: RecallRequest, signal: AbortSignal): Promise<ChatRequest | undefined> => {
    if (signal.aborted) return undefined;
    const owners = await load();
    const list = owners[req.petId];
    if (!list || list.length === 0) return undefined;

    const now = Date.now();
    const ranked = list
      .filter((memory) => memory.active)
      .map((memory) => ({
        memory,
        sim: similarity(req.userText, memory.fact),
        decay: decayScore(memory, now),
      }))
      .filter((hit) => hit.sim >= RECALL_MIN_SIMILARITY)
      .sort((a, b) => b.sim + 0.25 * b.decay - (a.sim + 0.25 * a.decay))
      .slice(0, RECALL_LIMIT);
    if (ranked.length === 0) return undefined;

    // 命中即算一次检索：衰减公式靠它把常用记忆留在前排。
    for (const hit of ranked) {
      hit.memory.retrievalCount += 1;
      hit.memory.lastRetrievalAt = now;
    }
    void enqueue(() => save(owners)).catch(() => undefined);

    const lines = ranked.map((hit, index) => `${index + 1}. [${TYPE_LABEL[hit.memory.type]}] ${hit.memory.fact}`);
    let block = EVIDENCE_HEADER + '\n' + lines.join('\n');
    if (block.length > EVIDENCE_LIMIT) block = block.slice(0, EVIDENCE_LIMIT) + '…';

    return { ...req.prepared, userText: block + '\n\n' + req.prepared.userText };
  };

  const capture = async (turn: CaptureTurn): Promise<void> => {
    const fact = turn.userText.trim();
    // 太短的多半是「嗯」「好」这类语气词，存下来只会稀释召回。
    if (fact.length < 4) return;

    await enqueue(async () => {
      const owners = await load();
      const list = (owners[turn.petId] ??= []);
      const now = Number.isFinite(turn.ts) && turn.ts > 0 ? turn.ts : Date.now();

      const ranked = list
        .filter((memory) => memory.active)
        .map((memory) => ({ memory, sim: similarity(fact, memory.fact) }))
        .sort((a, b) => b.sim - a.sim);

      const best = ranked[0];
      if (best && (best.sim >= MERGE_THRESHOLD || contains(best.memory.fact, fact))) {
        // 合并进最相似的一条：其余过阈值（或与新事实互相包含）的候选也并进来再退休，
        // 避免只留下最像的那条、丢掉它们各自的细节。
        best.memory.fact = mergeFact(best.memory.fact, fact);
        for (const hit of ranked.slice(1)) {
          if (hit.sim >= MERGE_THRESHOLD || contains(hit.memory.fact, fact)) {
            best.memory.fact = mergeFact(best.memory.fact, hit.memory.fact);
            hit.memory.active = false;
          }
        }
        best.memory.lastRetrievalAt = now;
        best.memory.retrievalCount += 1;
      } else {
        list.push({
          id: randomUUID(),
          fact: clip(fact),
          type: factType(fact),
          createdAt: now,
          lastRetrievalAt: now,
          retrievalCount: 1,
          active: true,
        });
        // Hebbian：与新记忆一起被激活的旧记忆获得一次强化。
        for (const hit of ranked) {
          if (hit.sim >= HEBB_THRESHOLD) {
            hit.memory.retrievalCount += 1;
            hit.memory.lastRetrievalAt = now;
          }
        }
      }

      prune(list, now);
      await save(owners);
    });
  };

  return {
    id: ASTRBOT_MEMORY_ID,
    name: 'AstrBot 记忆（本地）',
    timeoutMs: RECALL_TIMEOUT_MS,
    recall,
    capture,
  };
}

/**
 * 确保内置实现在注册表里；重复调用无副作用（多次装配、热重载都会经过这里）。
 *
 * 已经注册过时直接返回，不覆盖同 id 的另一份。
 *
 * @param deps - 落盘路径。
 */
export function ensureAstrBotMemory(deps: AstrBotMemoryDeps): void {
  if (resolveChatMemoryProvider(ASTRBOT_MEMORY_ID).id === ASTRBOT_MEMORY_ID) return;
  registerChatMemoryProvider(createAstrBotMemory(deps));
}

/** 身份类表述记为设定，其余记为普通事实；`ephemeral` 留给后续抽取实现。 */
function factType(fact: string): MemoryType {
  return /(?:我叫|我是|我的名字|记住|以后叫我|叫我)/.test(fact) ? 'persona' : 'fact';
}

/** 截断到单条上限，保留结尾省略号。 */
function clip(text: string): string {
  return text.length <= MAX_FACT_CHARS ? text : text.slice(0, MAX_FACT_CHARS) + '…';
}

/** 两条事实互相包含时视为同一条：字符相似度对「长句追加一句」不敏感，用包含关系兜底。 */
function contains(a: string, b: string): boolean {
  return a.includes(b) || b.includes(a);
}

/**
 * 合并两条事实：完全相同或互相包含时去重，否则用分号拼接。
 *
 * 超长时保留首尾各一半：开头通常是身份/偏好，结尾是这次的新信息。
 */
function mergeFact(base: string, next: string): string {
  if (base.includes(next)) return base;
  if (next.includes(base)) return next;
  const merged = base + '；' + next;
  if (merged.length <= MAX_FACT_CHARS) return merged;
  const half = Math.floor(MAX_FACT_CHARS / 2);
  return merged.slice(0, half) + '…' + merged.slice(-half);
}

/** 清掉已退休条目，再按容量上限淘汰衰减分数最低的；已退休条目不参与召回，留着只会让文件只增不减。 */
function prune(list: MemoryFact[], now: number): void {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!list[i].active) list.splice(i, 1);
  }
  if (list.length <= MAX_FACTS_PER_PET) return;
  list.sort((a, b) => decayScore(a, now) - decayScore(b, now));
  list.splice(0, list.length - MAX_FACTS_PER_PET);
}

/**
 * 衰减分数：时间越久越低，被召回越多越高，再乘类型权重。
 *
 * 公式照搬 AstrBot `MemoryChunk.compute_decay_score`：
 * `alpha * exp(-lambda * days * beta) + (1-alpha) * (1 - exp(-gamma * count))`，
 * 其中 `beta = 1 / (1 + a * count)`。
 */
function decayScore(memory: MemoryFact, now: number): number {
  const alpha = 0.5;
  const gamma = 0.1;
  const lambda = 0.05;
  const a = 0.1;
  const days = Math.max(0, now - memory.lastRetrievalAt) / 86_400_000;
  const beta = 1 / (1 + a * memory.retrievalCount);
  const score =
    alpha * Math.exp(-lambda * days * beta) + (1 - alpha) * (1 - Math.exp(-gamma * memory.retrievalCount));
  return score * IMPORTANCE[memory.type];
}

/** 字符二元组集合；去掉空白、标点与符号，中英文都按字切。 */
function bigrams(text: string): Set<string> {
  const plain = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const grams = new Set<string>();
  if (plain.length === 1) grams.add(plain);
  for (let i = 0; i + 1 < plain.length; i += 1) grams.add(plain.slice(i, i + 2));
  return grams;
}

/** Dice 系数：`2 * |交集| / (|A| + |B|)`，结果 0–1。 */
function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let hit = 0;
  for (const gram of left) if (right.has(gram)) hit += 1;
  return (2 * hit) / (left.size + right.size);
}

/**
 * 读记忆文件：不存在 → 空；解析失败/形状不对 → 记日志 + 空记忆（不备份、不改写源文件）。
 *
 * @param file - 记忆文件路径。
 * @returns 按宠物分组的记忆；坏条目逐条丢弃。
 */
async function readStore(file: string): Promise<Owners> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return {}; // 文件不存在 = 尚无记忆
  }
  try {
    const parsed = JSON.parse(raw) as { owners?: unknown };
    if (!parsed || typeof parsed !== 'object' || !parsed.owners || typeof parsed.owners !== 'object') {
      throw new Error('owners 不是对象');
    }
    const owners: Owners = {};
    for (const [petId, list] of Object.entries(parsed.owners as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const facts = list.filter(isMemoryFact);
      if (facts.length > 0) owners[petId] = facts;
    }
    return owners;
  } catch (error) {
    defaultLog(
      'error',
      '[dsh-pet] 长期记忆文件无法解析，按空记忆处理：' +
        file +
        '（' +
        (error instanceof Error ? error.message : String(error)) +
        '）',
    );
    return {};
  }
}

/** 校验一条记忆的形状；手改文件或旧版本留下的坏条目直接丢弃。 */
function isMemoryFact(value: unknown): value is MemoryFact {
  if (!value || typeof value !== 'object') return false;
  const fact = value as Partial<MemoryFact>;
  return (
    typeof fact.id === 'string' &&
    typeof fact.fact === 'string' &&
    fact.fact.trim() !== '' &&
    (fact.type === 'persona' || fact.type === 'fact' || fact.type === 'ephemeral') &&
    typeof fact.createdAt === 'number' &&
    typeof fact.lastRetrievalAt === 'number' &&
    typeof fact.retrievalCount === 'number' &&
    typeof fact.active === 'boolean'
  );
}
