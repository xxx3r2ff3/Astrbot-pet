# AstrBot 记忆系统 → dsh-pet 移植方案（最快实现）

> 目标：把 AstrBot 的长期记忆（agentic memory）拆出来，作为 dsh-pet 的一个**内置记忆 provider**。
>
> 原则：不改对话主流程、不加原生依赖、不做 WebUI；先跑通「写入 → 检索 → 注入 → 衰减」。
>
> 结论：**新增 1 个 host 模块 + 2 行装配代码**即可。JSON 落盘、字符二元组相似度、零额外模型调用、零 embedding 依赖。
>
> **实现状态**：最快版已落到 `dsh-pet/src/host/memory/astrbot.ts`，测试见 `dsh-pet/src/host/memory/astrbot.test.ts`；本文保留完整设计与代码骨架，便于后续扩展。

---

## 0. 先确认是哪一个「记忆系统」

AstrBot 仓库里有三套容易混淆的东西，别拆错：

| 名称 | 位置 | 是什么 | 本方案 |
| --- | --- | --- | --- |
| **agentic memory** | `astrbot/core/memory/` | 事实记忆：SQLite + FAISS + 合并 + 衰减 + `astr_add_memory` / `astr_query_memory` 工具 | ✅ **移植这套** |
| 群聊上下文 | `astrbot/builtin_stars/astrbot/group_chat_context.py` | 群聊消息环形缓冲，注入「上次回复之后」的群消息，不落库 | ❌ 不是事实记忆 |
| alkaid LTM | `/alkaid/ltm/*` + `LongTermMemory.vue` | 插件扩展的图记忆；本仓库只有 dashboard 调用侧，没有插件源码 | ❌ 不拆这套 |

> **重要**：`astrbot/core/memory/` 没有进 master。最后一次完整版本在 commit `944b81ce0`（`feat: agentic memory`，2025-11-21），随后被 `fbbaf1cd0`（`delete(memory)`）删除。当前 master 里搜不到这个目录。
>
> 看源码：
>
> ```bash
> git show 944b81ce0:astrbot/core/memory/memory_manager.py
> git show 944b81ce0:astrbot/core/memory/entities.py
> git show 944b81ce0:astrbot/core/memory/mem_db_sqlite.py
> git show 944b81ce0:astrbot/core/memory/tools.py
> git show 944b81ce0:astrbot/core/memory/_README.md
> ```

---

## 1. 目标架构

dsh-pet 已经有成熟的记忆接口，**不要改对话流程**：

- `src/host/chat-memory-provider.ts`：`ChatMemoryProvider` 契约（`recall` / `capture` / `generate`）+ 注册表。
- `src/host/plugin/chat-memory.ts`：
  - 生成前：`provider.recall(...)`，返回一份完整 `ChatRequest`；
  - 落盘后：`provider.capture(...)`，**不等待**，失败只记日志。
- 设置页的「记忆实现」下拉来自 `GET /memory/providers`（注册表自动列出）。
- 现有内置实现：`native`（只带最近 N 轮）和 `powercontext`（外部服务）。

新实现只需要实现 `recall` + `capture`，注册进同一张表：

```text
用户发言
  → chatWithPet()
  → provider.recall()            ← 新：查本地事实，拼「记忆证据块」
  → generateChat()
  → 写 memory.json（短期历史）
  → provider.capture()           ← 新：异步写 astrbot-memory.json
```

配置里 `memory.provider = "astrbot"` 即可切换；`chatMemoryRounds` 继续管短期历史，两者互不影响。

---

## 2. 简化决策（这是「最快」的关键）

| AstrBot 原实现 | dsh-pet 最快版 | 理由 |
| --- | --- | --- |
| SQLite（SQLModel + aiosqlite） | **一个 JSON 文件** | 单进程、几百条事实，JSON 足够；避免原生依赖和迁移 |
| FAISS 向量库 | **字符二元组 Dice 相似度** | 零依赖、零网络、中文可用；先跑通语义召回 |
| EmbeddingProvider | **不用** | DSH 的 `ctx.llm` 是对话模型，没有统一 embedding 接口；加配置会拖慢落地 |
| LLM 工具 `astr_add_memory` | **每轮对话后自动 `capture`** | dsh-pet 的聊天是纯文本生成，没有工具调用链；自动写入最直接 |
| LLM 工具 `astr_query_memory` | **生成前自动 `recall`** | 同上；召回结果拼进当前 user 文本 |
| LLM 合并多条相似记忆 | **字符串合并 + 去重** | 省掉每轮一次额外模型调用；后续可加 `merge` 回调 |
| Dashboard `MemoryPage.vue` | **不做** | 用现有设置页的下拉选择 provider 即可 |
| `owner_id = unified_msg_origin` | **`petId`** | dsh-pet 一只宠物一个记忆域 |

保留的 AstrBot 核心：

- `MemoryChunk` 的字段：`fact`、`createdAt`、`lastRetrievalAt`、`retrievalCount`、`memoryType`、`isActive`。
- 衰减公式（时间 + 检索次数 + 类型权重）。
- 相似合并阈值 `0.85`（本方案因改用字符相似度，下调到 `0.80`）。
- Hebbian 强化阈值 `0.70`（下调到 `0.65`）。
- 召回 `top_k = 5`，召回后更新 `retrievalCount` / `lastRetrievalAt`。
- 证据块注入位置与 PowerContext 一致（前插到当前 user 文本），文案用同一类「供参考、冲突时以用户为准」的写法。

---

## 3. 数据模型

文件：`<userRoot>/astrbot-memory.json`（`userRoot` 就是现在放 `memory.json` 的目录）。

```json
{
  "version": 1,
  "owners": {
    "pet-1": [
      {
        "id": "uuid",
        "fact": "我喜欢吃红烧肉",
        "type": "fact",
        "createdAt": 1760000000000,
        "lastRetrievalAt": 1760000000000,
        "retrievalCount": 1,
        "active": true
      }
    ]
  }
}
```

TypeScript：

```ts
type MemoryType = 'persona' | 'fact' | 'ephemeral';

interface MemoryFact {
  id: string;
  fact: string;
  type: MemoryType;
  createdAt: number;
  lastRetrievalAt: number;
  retrievalCount: number;
  active: boolean;
}

type Owners = Record<string, MemoryFact[]>;
```

只存**用户这句话**（AstrBot 的事实条目也是用户侧信息），不存宠物回复：

- 避免自我对话污染；
- 减少隐私面；
- 相似度不会被「用户：」「宠物：」这类公共前缀抬高。

---

## 4. 算法

### 4.1 相似度（替代 embedding）

字符二元组 Dice 系数，对中文和英文都够用：

```ts
function bigrams(text: string): Set<string> {
  const plain = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const grams = new Set<string>();
  if (plain.length === 1) grams.add(plain);
  for (let i = 0; i + 1 < plain.length; i += 1) grams.add(plain.slice(i, i + 2));
  return grams;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let hit = 0;
  for (const gram of left) if (right.has(gram)) hit += 1;
  return (2 * hit) / (left.size + right.size);
}
```

> 相似度是 0–1；阈值见下方常量。中文同义改写（「红烧肉」vs「五花肉」）召回会弱于 embedding，这是第一版接受的取舍。

### 4.2 衰减分数（照搬 AstrBot）

```ts
const IMPORTANCE: Record<MemoryType, number> = { persona: 1.3, fact: 1.0, ephemeral: 0.8 };

function decayScore(memory: MemoryFact, now: number): number {
  const alpha = 0.5;
  const gamma = 0.1;
  const lambda = 0.05;
  const a = 0.1;
  const days = Math.max(0, now - memory.lastRetrievalAt) / 86_400_000;
  const beta = 1 / (1 + a * memory.retrievalCount);
  const score =
    alpha * Math.exp(-lambda * days * beta) +
    (1 - alpha) * (1 - Math.exp(-gamma * memory.retrievalCount));
  return score * IMPORTANCE[memory.type];
}
```

### 4.3 写入（capture）

对应 AstrBot `MemoryManager.add_memory`：

1. 取该宠物所有 active 事实，按与这句话的相似度排序。
2. 最相似的一条 `sim >= MERGE_THRESHOLD`（或与新事实互相包含）：
   - 把新事实合并进这一条（去重 + 拼接 + 长度上限），`retrievalCount += 1`，`lastRetrievalAt = now`；
   - 其余 `sim >= MERGE_THRESHOLD` 的候选也合并进来，再标记 `active = false`（避免丢掉它们各自的细节）。
3. 否则新建一条：
   - `type` 用简单规则：命中「我叫 / 我是 / 记住 / 以后叫我」→ `persona`，否则 `fact`；
   - `retrievalCount = 1`，`lastRetrievalAt = now`；
   - 对所有 `sim >= HEBB_THRESHOLD` 的旧事实做 Hebbian 强化（`retrievalCount += 1` + 刷新时间）。
4. 超过 `MAX_FACTS_PER_PET` 时，按衰减分数从低到高删除。

### 4.4 召回（recall）

对应 AstrBot `query_memory` + 动态检索的混合版：

1. 取该宠物的 active 事实。
2. 过滤 `sim < RECALL_MIN_SIMILARITY`。
3. 按 `sim + 0.25 * decayScore` 降序，取前 `RECALL_LIMIT` 条。
4. 命中条目的 `retrievalCount += 1`、`lastRetrievalAt = now`，异步落盘。
5. 拼证据块，前插到 `prepared.userText`：

```text
以下是从长期记忆里检索到的相关信息，供你参考；与用户这次说的话冲突时，以用户为准：
1. [事实] 我喜欢吃红烧肉

<用户这次说的话>
```

没有命中时返回 `undefined`，本轮完全不介入。

### 4.5 常量

```ts
const MERGE_THRESHOLD = 0.80;       // 原 0.85，字符相似度下调
const HEBB_THRESHOLD = 0.65;        // 原 0.70
const RECALL_MIN_SIMILARITY = 0.10; // 低于此值视为不相关
const RECALL_LIMIT = 5;             // 原 top_k 默认 5
const MAX_FACTS_PER_PET = 200;
const MAX_FACT_CHARS = 400;
const EVIDENCE_LIMIT = 2000;
const RECALL_TIMEOUT_MS = 2000;     // 纯本地，2s 足够
```

---

## 5. 新增文件：`dsh-pet/src/host/memory/astrbot.ts`

完整骨架，可直接落盘后微调：

```ts
/**
 * 内置长期记忆实现：AstrBot agentic memory 的本地简化版。
 *
 * 保留事实存储、相似合并、Hebbian 强化、衰减排序与召回注入；
 * 去掉 SQLite/FAISS/embedding provider、LLM 工具调用与 WebUI。
 * 用 JSON + 字符二元组相似度，零原生依赖、零额外模型调用。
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

type MemoryType = 'persona' | 'fact' | 'ephemeral';

interface MemoryFact {
  id: string;
  fact: string;
  type: MemoryType;
  createdAt: number;
  lastRetrievalAt: number;
  retrievalCount: number;
  active: boolean;
}

type Owners = Record<string, MemoryFact[]>;

const IMPORTANCE: Record<MemoryType, number> = { persona: 1.3, fact: 1.0, ephemeral: 0.8 };
const MERGE_THRESHOLD = 0.8;
const HEBB_THRESHOLD = 0.65;
const RECALL_MIN_SIMILARITY = 0.1;
const RECALL_LIMIT = 5;
const MAX_FACTS_PER_PET = 200;
const MAX_FACT_CHARS = 400;
const EVIDENCE_LIMIT = 2000;
const RECALL_TIMEOUT_MS = 2000;
const EVIDENCE_HEADER =
  '以下是从长期记忆里检索到的相关信息，供你参考；与用户这次说的话冲突时，以用户为准：';
const TYPE_LABEL: Record<MemoryType, string> = { persona: '设定', fact: '事实', ephemeral: '琐事' };

/** 记忆实现需要的依赖。 */
export interface AstrBotMemoryDeps {
  /** 落盘路径，通常是 `<userRoot>/astrbot-memory.json`。 */
  readonly file: string;
}

/**
 * 造 AstrBot 风格本地记忆实现。
 */
export function createAstrBotMemory(deps: AstrBotMemoryDeps): ChatMemoryProvider {
  let cache: Owners | undefined;
  let loading: Promise<Owners> | undefined;
  let queue: Promise<void> = Promise.resolve();

  const load = (): Promise<Owners> => {
    if (cache !== undefined) return Promise.resolve(cache);
    loading ??= readStore(deps.file).then((owners) => (cache = owners));
    return loading;
  };

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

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

    for (const hit of ranked) {
      hit.memory.retrievalCount += 1;
      hit.memory.lastRetrievalAt = now;
    }
    void enqueue(() => save(owners)).catch(() => undefined);

    const lines = ranked.map(
      (hit, index) => `${index + 1}. [${TYPE_LABEL[hit.memory.type]}] ${hit.memory.fact}`,
    );
    let block = EVIDENCE_HEADER + '\n' + lines.join('\n');
    if (block.length > EVIDENCE_LIMIT) block = block.slice(0, EVIDENCE_LIMIT) + '…';

    return { ...req.prepared, userText: block + '\n\n' + req.prepared.userText };
  };

  const capture = async (turn: CaptureTurn): Promise<void> => {
    const fact = turn.userText.trim();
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
 */
export function ensureAstrBotMemory(deps: AstrBotMemoryDeps): void {
  if (resolveChatMemoryProvider(ASTRBOT_MEMORY_ID).id === ASTRBOT_MEMORY_ID) return;
  registerChatMemoryProvider(createAstrBotMemory(deps));
}

function factType(fact: string): MemoryType {
  return /(?:我叫|我是|我的名字|记住|以后叫我|叫我)/.test(fact) ? 'persona' : 'fact';
}

function clip(text: string): string {
  return text.length <= MAX_FACT_CHARS ? text : text.slice(0, MAX_FACT_CHARS) + '…';
}

function contains(a: string, b: string): boolean {
  return a.includes(b) || b.includes(a);
}

function mergeFact(base: string, next: string): string {
  if (base.includes(next)) return base;
  if (next.includes(base)) return next;
  const merged = base + '；' + next;
  if (merged.length <= MAX_FACT_CHARS) return merged;
  const half = Math.floor(MAX_FACT_CHARS / 2);
  return merged.slice(0, half) + '…' + merged.slice(-half);
}

function prune(list: MemoryFact[], now: number): void {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!list[i].active) list.splice(i, 1);
  }
  if (list.length <= MAX_FACTS_PER_PET) return;
  list.sort((a, b) => decayScore(a, now) - decayScore(b, now));
  list.splice(0, list.length - MAX_FACTS_PER_PET);
}

function decayScore(memory: MemoryFact, now: number): number {
  const alpha = 0.5;
  const gamma = 0.1;
  const lambda = 0.05;
  const a = 0.1;
  const days = Math.max(0, now - memory.lastRetrievalAt) / 86_400_000;
  const beta = 1 / (1 + a * memory.retrievalCount);
  const score =
    alpha * Math.exp(-lambda * days * beta) +
    (1 - alpha) * (1 - Math.exp(-gamma * memory.retrievalCount));
  return score * IMPORTANCE[memory.type];
}

function bigrams(text: string): Set<string> {
  const plain = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
  const grams = new Set<string>();
  if (plain.length === 1) grams.add(plain);
  for (let i = 0; i + 1 < plain.length; i += 1) grams.add(plain.slice(i, i + 2));
  return grams;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let hit = 0;
  for (const gram of left) if (right.has(gram)) hit += 1;
  return (2 * hit) / (left.size + right.size);
}

async function readStore(file: string): Promise<Owners> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    return {};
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

function isMemoryFact(value: unknown): value is MemoryFact {
  if (!value || typeof value !== 'object') return false;
  const fact = value as Partial<MemoryFact>;
  return (
    typeof fact.id === 'string' &&
    typeof fact.fact === 'string' &&
    (fact.type === 'persona' || fact.type === 'fact' || fact.type === 'ephemeral') &&
    typeof fact.createdAt === 'number' &&
    typeof fact.lastRetrievalAt === 'number' &&
    typeof fact.retrievalCount === 'number' &&
    typeof fact.active === 'boolean'
  );
}
```

---

## 6. 装配：只改 2 个文件

### 6.1 `dsh-pet/src/shared/memory.ts`

加一行常量（宿主和设置页共用同一个 id）：

```ts
/** 内置 AstrBot 风格本地记忆实现的 id。 */
export const ASTRBOT_MEMORY_ID = 'astrbot';
```

### 6.2 `dsh-pet/src/host/index.ts`

导入并注册（`join` 已经导入过）：

```ts
import { ensureAstrBotMemory } from './memory/astrbot.ts';

// 放在 ensurePowerContextMemory(...) 后面
ensureAstrBotMemory({ file: join(userRoot, 'astrbot-memory.json') });
```

就这些。`memory.provider = "astrbot"` 时会自动解析到新实现；未注册时仍回落 `native`。

---

## 7. 配置与 UI

### 7.1 选择实现

设置页「长期记忆 → 记忆实现」下拉会自动多出「AstrBot 记忆（本地）」。

选它之后，PowerContext 的地址/令牌字段会隐藏，但配置里的 `powercontext` 段会原样保留（默认值就有），所以不需要改设置页。

另有一个反向实现 `astrbot-chat`：把宠物右键对话交给 AstrBot OpenAPI，配置与用法见 [ASTRBOT-CHAT.md](ASTRBOT-CHAT.md)。

配置文件长这样：

```jsonc
{
  "memory": {
    "provider": "astrbot",
    "powercontext": { "endpoint": "http://127.0.0.1:8000", "token": "", "optimizeQuery": false }
  }
}
```

### 7.2 可选：让它成为默认

改 `dsh-pet/assets/config.jsonc`：

```jsonc
"memory": {
  "provider": "astrbot",
  "powercontext": { "endpoint": "http://127.0.0.1:8000", "token": "", "optimizeQuery": false }
}
```

> 不建议第一版就改默认：会改变所有现有用户的行为，先让用户自己选。

### 7.3 可选：修设置页的一个保存条件

`dsh-pet/src/standalone/settings-page/script/pets.ts` 目前只有 `provider && powercontext.endpoint` 都非空才提交 `memory` 段：

```ts
...(state.globals.memory.provider && state.globals.memory.powercontext.endpoint
  ? { memory: state.globals.memory }
  : {}),
```

正常 UI 流程里 `powercontext.endpoint` 有默认值，所以选 `astrbot` 也能保存。只有手动把 endpoint 清空时才会丢 provider。要更稳可以改成：

```ts
...(state.globals.memory.provider ? { memory: state.globals.memory } : {}),
```

**第一版可以不改**，先把主链路跑通。

---

## 8. 测试

新增 `dsh-pet/src/host/memory/astrbot.test.ts`，直接测 `createAstrBotMemory`（不要走全局注册表，避免用例互相影响）。

必须覆盖：

1. **写入 + 召回**：capture 一条「我喜欢吃红烧肉」→ recall「红烧肉怎么做」→ 返回的 `userText` 含证据块。
2. **宠物隔离**：`pet-1` 的记忆不会出现在 `pet-2` 的召回里。
3. **相似合并**：两条高度相似的句子只留一条 active，`retrievalCount` 增加。
4. **衰减与容量**：超过上限时先淘汰 `lastRetrievalAt` 最旧的那条，而不是按写入顺序。
5. **坏文件**：写入非法 JSON → recall 返回 `undefined` 不抛错；后续 capture 能重建文件。
6. **并发写**：同时发多个 capture，文件里每条都在（验证串行队列）。

跑单测：

```bash
cd dsh-pet
node --experimental-strip-types --import ./scripts/test-register.mjs \
  --test src/host/memory/astrbot.test.ts
```

手工验收：

1. 设置页选「AstrBot 记忆（本地）」，聊一句「我喜欢吃红烧肉」。
2. 看 `<userRoot>/astrbot-memory.json` 出现这条事实。
3. 把「对话记忆轮数」调成 0（清掉短期历史），再问「我喜欢吃什么」——能答出来说明 recall 生效。
4. 重启 dsh-pet，事实还在。
5. 两只宠物分别聊不同偏好，互不串。
6. 手动把 JSON 改坏，聊天仍能正常回复，日志只有一条解析失败。

---

## 9. 边界与不变量

- **不阻塞对话**：`capture` 由核心异步调用；`recall` 纯本地读缓存，`timeoutMs = 2000` 兜底。
- **失败隔离**：文件坏、写盘失败、形状不对，都只影响记忆，不影响这一轮回复。
- **隐私**：日志只记「petId + 条数 + 失败原因」，**禁止打印 fact 内容**。
- **单进程写**：dsh-pet host 是唯一写方；模块内用 Promise 队列串行化 read-modify-write。
- **按宠物隔离**：`owners[petId]`，召回只查当前 `petId`。
- **容量上限**：每只宠物最多 200 条 active，超出按衰减分数淘汰。
- **删除宠物**：长期记忆按 `petId` 分桶留在 JSON 里，目前不随宠物删除自动清理；需要时后续加 `deleteOwner` 钩子。
- **只记新对话**：切换到 `astrbot` 后只捕获之后的用户消息，不回填 `memory.json` 里的旧历史；需要时后续加一次性导入。
- **幂等装配**：`ensureAstrBotMemory` 重复调用不会重复注册。

---

## 10. 最快落地顺序（约 1.5–2 小时）

- [x] 1. `src/shared/memory.ts` 加 `ASTRBOT_MEMORY_ID`（2 分钟）。
- [x] 2. 新建 `src/host/memory/astrbot.ts`，粘贴上面的骨架（60–90 分钟，主要是按仓库 ESLint 风格微调）。
- [x] 3. `src/host/index.ts` 加 import + `ensureAstrBotMemory`（2 分钟）。
- [x] 4. 写 4–6 个测试用例（30 分钟）。
- [ ] 5. 设置页选「AstrBot 记忆（本地）」，手工跑一遍（5 分钟）。

**不要做的事**（第一版全部砍掉）：

- ❌ 不引入 `better-sqlite3` / `faiss-node` / 任何原生模块。
- ❌ 不接 embedding 接口，不加 embedding 配置项。
- ❌ 不移植 `MemoryPage.vue` / `dashboard/routes/memory.py`。
- ❌ 不改 `chatWithPet` / `generateChat` / `writeTurn`。
- ❌ 不做记忆管理 UI（查看、删除、编辑）；需要时直接改 JSON 或后续加路由。

---

## 11. 后续可选增强（接口不变）

按优先级：

1. **LLM 事实抽取**（对应 `astr_add_memory`）
   - 在 `capture` 里调一次 `generateChat`，system 用「抽取值得长期记住的用户事实，输出 JSON 数组，没有就输出 []」；
   - 把 `extract` 作为依赖从 `index.ts` 注入，失败回落原始 `userText`；
   - 代价：每轮多一次模型调用；可以先按「每 N 轮」或「用户消息长度 ≥ 8」触发。

2. **LLM 合并**（对应 AstrBot 的 `_merge_multiple_memories`）
   - `merge` 依赖注入，`sim >= 0.85` 时调一次 `generateChat` 合并；
   - 失败回落字符串拼接。

3. **Embedding 召回**（对应 FAISS）
   - 用现有 `openai` 依赖调 `/v1/embeddings`，把向量存进 JSON；
   - 余弦相似度替代 `similarity()`，阈值恢复 `0.85 / 0.70`；
   - 需要新增 embedding 模型配置，设置页加两个字段。

4. **SQLite**（对应 `mem_db_sqlite.py`）
   - Node 22 的 `node:sqlite` 仍带实验标记；等事实量上千条再考虑；
   - 接口不变，只换 `readStore` / `save`。

5. **记忆管理路由/UI**
   - 加 `GET /memory/facts?pet=...`、`DELETE /memory/facts/:id`；
   - 不做也不影响主流程。

---

## 附录：AstrBot 源码对照

| 文件 | 行数 | 内容 | dsh-pet 对应 |
| --- | --- | --- | --- |
| `astrbot/core/memory/entities.py` | 63 | `MemoryChunk` 字段 + `compute_decay_score` | `MemoryFact` + `decayScore()` |
| `astrbot/core/memory/mem_db_sqlite.py` | 174 | SQLite CRUD、索引、WAL | `readStore` / `save` |
| `astrbot/core/memory/memory_manager.py` | 281 | add / query / merge / Hebbian | `capture` / `recall` / `mergeFact` |
| `astrbot/core/memory/tools.py` | 156 | `astr_add_memory` / `astr_query_memory` | 自动 `capture` / 自动 `recall` |
| `astrbot/core/memory/_README.md` | 76 | 衰减公式与 ADD/QUERY 流程 | 本文第 4 节 |
| `astrbot/dashboard/routes/memory.py` | 174 | 初始化 embedding / merge provider | 不做 |
| `dashboard/src/views/MemoryPage.vue` | 358 | 记忆管理页 | 不做 |

AstrBot 原常量：

```python
MERGE_THRESHOLD = 0.85
HEBB_THRESHOLD = 0.70
MEMORY_TYPE_IMPORTANCE = {"persona": 1.3, "fact": 1.0, "ephemeral": 0.8}
# decay: alpha=0.5, gamma=0.1, lambda_=0.05, a=0.1
# add:   retrieve k=20, fetch_k=50, 取前 3 条 sim >= 0.85 合并
# query: top_k=5，按 decay_score 降序，命中后 retrieval_count += 1
```

移植时只需要记住一句话：**AstrBot 的「记忆」不是聊天记录，而是可合并、可衰减、可强化的事实条目；聊天记录继续由 dsh-pet 的 `memory.json` 管。**
