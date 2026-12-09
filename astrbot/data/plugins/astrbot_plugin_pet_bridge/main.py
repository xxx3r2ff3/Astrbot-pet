"""Bridge AstrBot's final LLM replies to the dsh-pet desktop bubble.

The desktop pet runs in standalone mode and exposes
``POST /dsh-pet-7340/broadcast``. That endpoint requires the per-process token
stored in ``$DSH_HOME/dsh-pet/standalone-runtime.json``, so this plugin
discovers the current port and token from that file instead of hard-coding
them.

Only the final plain-text LLM response is forwarded. The pet runs no model of
its own for this path; it just renders the text in its bubble.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from typing import Final

import aiohttp

from astrbot.api import logger, star
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.provider import LLMResponse

ROUTE: Final = "/dsh-pet-7340/broadcast"
REQUEST_TIMEOUT_SEC: Final = 2.0
FAILURE_LOG_INTERVAL_SEC: Final = 30.0
MIN_BUBBLE_MS: Final = 8_000
MAX_BUBBLE_MS: Final = 60_000
BUBBLE_BASE_MS: Final = 2_000
BUBBLE_MS_PER_CHAR: Final = 80
# 反向桥（桌宠右键 → AstrBot OpenAPI）使用的 WebChat 用户名。
# 这条链路的回复已经由桌宠自己的 /chat 显示，不能再由本插件推一遍。
PET_ASTRBOT_USERNAME: Final = os.environ.get("DSH_PET_ASTRBOT_USERNAME", "dsh-pet").strip() or "dsh-pet"


class Main(star.Star):
    """Forward final LLM replies to the running dsh-pet standalone window."""

    def __init__(self, context: star.Context) -> None:
        super().__init__(context)
        self._tasks: set[asyncio.Task[None]] = set()
        self._last_failure_log = 0.0

    async def terminate(self) -> None:
        """Cancel in-flight pushes when AstrBot unloads the plugin."""
        for task in list(self._tasks):
            task.cancel()
        self._tasks.clear()

    @filter.on_llm_response()
    async def forward_to_pet(self, event: AstrMessageEvent, response: LLMResponse) -> None:
        """Queue the final reply without blocking AstrBot's send path."""
        if response.is_chunk or response.role == "err":
            return
        # 桌宠自己通过 OpenAPI 发起的对话会由宠物端显示，跳过以免同一条气泡写两遍。
        if event.get_platform_name() == "webchat" and event.get_sender_id() == PET_ASTRBOT_USERNAME:
            return
        text = (response.completion_text or "").strip()
        if not text:
            return
        task = asyncio.create_task(self._push(text))
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _push(self, text: str) -> None:
        target = _target()
        if target is None:
            return
        url, token = target
        body = {
            "text": text,
            "duration": _bubble_duration(text),
            "anim": True,
        }
        headers = {"x-dsh-pet-token": token} if token else {}
        try:
            timeout = aiohttp.ClientTimeout(total=REQUEST_TIMEOUT_SEC)
            async with aiohttp.ClientSession(timeout=timeout) as session:
                async with session.post(url, json=body, headers=headers) as response:
                    payload = await response.json(content_type=None)
                    if response.status != 200:
                        self._log_failure(f"HTTP {response.status}")
                    elif not isinstance(payload, dict) or payload.get("ok") is not True:
                        self._log_failure(str(payload))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a bridge failure must not break the bot
            self._log_failure(str(exc))

    def _log_failure(self, message: str) -> None:
        now = asyncio.get_running_loop().time()
        if now - self._last_failure_log < FAILURE_LOG_INTERVAL_SEC:
            return
        self._last_failure_log = now
        logger.warning(f"[pet-bridge] failed to push reply to dsh-pet: {message}")


def _target() -> tuple[str, str] | None:
    """Return ``(broadcast_url, token)``, or ``None`` when the pet is not running."""
    override = os.environ.get("DSH_PET_BROADCAST_URL", "").strip()
    if override:
        return override, os.environ.get("DSH_PET_TOKEN", "").strip()

    runtime = _runtime_state()
    if runtime is None:
        return None
    port, token = runtime
    pet_id = os.environ.get("DSH_PET_ID", "main").strip() or "main"
    return f"http://127.0.0.1:{port}{ROUTE}?pet={pet_id}&surface=desktop", token


def _runtime_state() -> tuple[int, str] | None:
    home = Path(os.environ.get("DSH_HOME") or Path.home() / ".dsh")
    file = home / "dsh-pet" / "standalone-runtime.json"
    try:
        data = json.loads(file.read_text(encoding="utf-8"))
        port = int(data["port"])
        token = str(data["token"])
    except (OSError, ValueError, TypeError, KeyError):
        return None
    if not 1 <= port <= 65535 or not token:
        return None
    return port, token


def _bubble_duration(text: str) -> int:
    return max(MIN_BUBBLE_MS, min(MAX_BUBBLE_MS, BUBBLE_BASE_MS + len(text) * BUBBLE_MS_PER_CHAR))
