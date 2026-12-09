/**
 * 把 dsh-pet 的对话生成接到 AstrBot 的 OpenAPI：宠物右键发送的文本交给 AstrBot
 * 的 `/api/v1/chat`，拿回最终文本后由宠物气泡显示。
 *
 * 只实现 `generate`：不召回、不写 dsh-pet 的本地长期记忆——上下文、人格与记忆都由
 * AstrBot 的会话负责。配置放在 `<userRoot>/astrbot-openapi.json`，也支持同名环境变量。
 *
 * 必须始终成立：配置文件里的 API Key 不写日志、不进错误文案；AstrBot 不在线时只返回
 * 结构化失败，不影响宠物进程。
 * @module dsh-pet/src/host/memory/astrbot-chat
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  registerChatMemoryProvider,
  resolveChatMemoryProvider,
  type ChatMemoryProvider,
} from '../chat-memory-provider.ts';
import type { ChatGenerateInput, ChatGenerateResult } from '../chat.ts';
import { ASTRBOT_CHAT_ID } from '../../shared/memory.ts';

/** AstrBot WebUI 默认地址下的对话接口。 */
const DEFAULT_ENDPOINT = 'http://127.0.0.1:6185/api/v1/chat';
/** OpenAPI 的 username：稳定、非管理员即可；写进 AstrBot 的 WebChat 会话归属。 */
const DEFAULT_USERNAME = 'dsh-pet';
/** 稳定 session id：同一个值让 AstrBot 保持上下文；换掉等于开新会话。 */
const DEFAULT_SESSION = 'dsh-pet';

/** 配置文件形状；缺省字段回落到环境变量与内置默认。 */
interface AstrBotOpenApiConfig {
  /** 完整对话接口地址，通常以 `/api/v1/chat` 结尾。 */
  readonly endpoint: string;
  /** AstrBot WebUI → 设置 → OpenAPI 创建的 Key。 */
  readonly apiKey: string;
  /** 调用方声明的 WebChat 用户标识。 */
  readonly username: string;
  /** AstrBot 会话 id；同一个宠物建议固定。 */
  readonly sessionId: string;
}

/** 装配期依赖。 */
export interface AstrBotChatDeps {
  /** OpenAPI 配置路径，通常是 `<userRoot>/astrbot-openapi.json`。 */
  readonly file: string;
}

/**
 * 造 AstrBot OpenAPI 对话实现。
 *
 * @param deps - 配置文件路径。
 * @returns 注册表认得的实现；只带 `generate`。
 */
export function createAstrBotChat(deps: AstrBotChatDeps): ChatMemoryProvider {
  const generate = async (input: ChatGenerateInput, signal: AbortSignal): Promise<ChatGenerateResult> => {
    const config = await readConfig(deps.file);
    if (config === undefined) {
      return {
        ok: false,
        reason: 'provider-missing',
        message: `AstrBot OpenAPI 未配置：请在 ${deps.file} 填写 apiKey（或在环境变量里设置 ASTRBOT_API_KEY）`,
      };
    }

    let response: Response;
    try {
      response = await fetch(config.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          message: input.userText,
          username: config.username,
          session_id: config.sessionId,
          enable_streaming: true,
        }),
        signal,
      });
    } catch (error) {
      return {
        ok: false,
        reason: 'generate-error',
        message: '连接 AstrBot 失败：' + (error instanceof Error ? error.message : String(error)),
      };
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 200);
      } catch {
        // 错误体读不到就只报状态码；不为了诊断把请求细节带进来。
      }
      return {
        ok: false,
        reason: 'generate-error',
        message: `AstrBot HTTP ${response.status}${detail === '' ? '' : '：' + detail}`,
      };
    }

    let raw: string;
    try {
      raw = await response.text();
    } catch (error) {
      return {
        ok: false,
        reason: 'generate-error',
        message: '读取 AstrBot 响应失败：' + (error instanceof Error ? error.message : String(error)),
      };
    }

    const parsed = parseReply(raw);
    if (parsed.error !== undefined) return { ok: false, reason: 'generate-error', message: parsed.error };
    const text = parsed.text.trim();
    if (text === '') return { ok: false, reason: 'generate-error', message: 'AstrBot 返回了空文本' };
    return { ok: true, text };
  };

  return {
    id: ASTRBOT_CHAT_ID,
    name: 'AstrBot 对话（Open API）',
    generate,
  };
}

/**
 * 确保 AstrBot OpenAPI 实现在注册表里；重复调用无副作用。
 *
 * @param deps - 配置文件路径。
 */
export function ensureAstrBotChat(deps: AstrBotChatDeps): void {
  if (resolveChatMemoryProvider(ASTRBOT_CHAT_ID).id === ASTRBOT_CHAT_ID) return;
  ensureConfigFile(deps.file);
  registerChatMemoryProvider(createAstrBotChat(deps));
}

/** 首次装配时写一份带空 Key 的模板，方便用户直接编辑；已存在时绝不覆盖。 */
function ensureConfigFile(file: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify(
        {
          endpoint: DEFAULT_ENDPOINT,
          apiKey: '',
          username: DEFAULT_USERNAME,
          sessionId: DEFAULT_SESSION,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    );
  } catch {
    // 已存在或无写权限：保持原文件不动，generate 会给出明确的“未配置”提示。
  }
}

/** 解析 SSE 正文：只收集 `plain` 文本，`error` 立即中断，`end` 收尾。 */
function parseReply(raw: string): { text: string; error?: string } {
  // 业务失败可能不走 SSE，而是 HTTP 200 + { status: 'error', message }。
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed) as { status?: unknown; message?: unknown };
      if (body.status === 'error' && typeof body.message === 'string') return { text: '', error: body.message };
    } catch {
      // 不是完整 JSON：按 SSE 继续解析。
    }
  }

  let text = '';
  // AstrBot 用 `data: {...}\n\n` 分帧；心跳是 `: heartbeat`，没有 data 行，自然跳过。
  for (const frame of raw.replace(/\r\n/g, '\n').split('\n\n')) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (data === '') continue;

    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      continue; // 坏帧不把整轮回答打崩
    }
    if (!event || typeof event !== 'object') continue;

    const typed = event as { type?: unknown; data?: unknown };
    if (typed.type === 'plain' && typeof typed.data === 'string') {
      text += typed.data;
      continue;
    }
    if (typed.type === 'error') {
      const errorData = typed.data;
      const message =
        errorData &&
        typeof errorData === 'object' &&
        typeof (errorData as { message?: unknown }).message === 'string'
          ? (errorData as { message: string }).message
          : 'AstrBot 返回错误';
      return { text, error: message };
    }
    if (typed.type === 'end') break;
  }
  return { text };
}

/**
 * 读 OpenAPI 配置：文件优先，缺字段回落到环境变量。
 *
 * @param file - 配置文件路径。
 * @returns 配置；没有 API Key 时 `undefined`。
 */
async function readConfig(file: string): Promise<AstrBotOpenApiConfig | undefined> {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    // 文件不存在或不是合法 JSON：继续看环境变量，不把解析错误写进日志（可能含密钥）。
  }

  const textField = (key: string): string => (typeof parsed[key] === 'string' ? (parsed[key] as string).trim() : '');
  const apiKey = textField('apiKey') || (process.env.ASTRBOT_API_KEY ?? '').trim();
  if (apiKey === '') return undefined;

  const endpoint =
    textField('endpoint') || (process.env.ASTRBOT_OPENAPI_URL ?? '').trim() || DEFAULT_ENDPOINT;
  const username =
    textField('username') || (process.env.ASTRBOT_OPENAPI_USERNAME ?? '').trim() || DEFAULT_USERNAME;
  const sessionId =
    textField('sessionId') || (process.env.ASTRBOT_OPENAPI_SESSION ?? '').trim() || DEFAULT_SESSION;
  return { endpoint, apiKey, username, sessionId };
}
