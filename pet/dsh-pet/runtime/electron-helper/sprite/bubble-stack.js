/**
 * 漫画式多气泡：一条回复按台词 / 段落拆成多个泡，流式逐段长出，位置带抖动不呆板。
 *
 * 协议来自宿主 `pets.<id>.say.data.bubble = { reply, index, partial }`：
 * - `reply` 变化 = 新一轮回复，旧泡全部清掉；
 * - 同一个 `index` 反复写 = 这个泡在长大（`partial: true` 期间不定时收起）；
 * - `partial: false` = 这一段说完，按 `duration` 到期淡出。
 *
 * 没有 `bubble` 字段的 `say` 仍然走原来的单气泡（sprite/bubble.js），互不影响。
 *
 * @module dsh-pet/runtime/electron-helper/sprite-bubble-stack
 */
'use strict';

/** 同屏最多几个泡：皮套窗口就那么大，再多会叠到宠物脸上。 */
const STACK_LIMIT = 3;
/** 每个槽位的横向偏移（× 宠物尺寸）与倾角（度），按加入顺序循环取用。 */
const STACK_JITTER = [
  { dx: -0.14, rot: -2.4 },
  { dx: 0.12, rot: 1.8 },
  { dx: -0.03, rot: -1.1 },
  { dx: 0.16, rot: 2.6 },
];
/** 泡与泡之间的竖直间距（× 宠物尺寸）。 */
const STACK_GAP_RATIO = 0.06;
/** 淡出动画时长（ms），与 CSS 的 .is-stack-out 过渡同值。 */
const STACK_FADE_MS = 260;
/** 定稿泡的默认展示时长（宿主没给 duration 时）。 */
const STACK_DEFAULT_MS = 12000;

Object.assign(PetSprite.prototype, {
  /**
   * 收到一条分段气泡。同 index 更新文本；新 index 建新泡并往上摊。
   * @param {{text: string, duration?: number, reply?: string, index?: number, partial?: boolean}} cue
   */
  showStackCue(cue) {
    if (!cue || typeof cue.text !== 'string' || cue.text === '') return;
    const reply = String(cue.reply ?? '');
    if (this.stackReply !== reply) {
      this.clearStack();
      this.stackReply = reply;
    }
    const index = Number.isInteger(cue.index) ? cue.index : 0;
    let entry = this.stackBubbles.find((item) => item.index === index);
    if (!entry) {
      entry = {
        index,
        el: this.createStackBubble(),
        timer: null,
        partial: true,
        text: '',
      };
      this.stackBubbles.push(entry);
    }
    if (entry.text !== cue.text) {
      entry.text = cue.text;
      entry.el.textContent = cue.text;
      entry.el.classList.add('is-on');
    }
    entry.partial = cue.partial === true;
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (!entry.partial) {
      const duration =
        typeof cue.duration === 'number' && Number.isFinite(cue.duration) && cue.duration > 0
          ? cue.duration
          : STACK_DEFAULT_MS;
      entry.timer = window.setTimeout(() => this.dismissStackBubble(entry), duration);
    }
    this.trimStack();
    this.layoutStack();
  },

  /** 建一个空泡挂到精灵容器里；位置由 layoutStack 写行内样式。 */
  createStackBubble() {
    const el = document.createElement('div');
    el.className = 'pet-bubble is-stack';
    el.setAttribute('aria-hidden', 'true');
    this.el.appendChild(el);
    return el;
  },

  /** 超限时先收最老的：它那一段台词已经被后文接走，留着也看不到。 */
  trimStack() {
    while (this.stackBubbles.length > STACK_LIMIT) {
      const oldest = this.stackBubbles.shift();
      this.removeStackBubble(oldest);
    }
  },

  dismissStackBubble(entry) {
    const at = this.stackBubbles.indexOf(entry);
    if (at < 0) return;
    this.stackBubbles.splice(at, 1);
    entry.timer = null;
    this.removeStackBubble(entry);
    this.layoutStack();
  },

  removeStackBubble(entry) {
    if (entry.timer !== null) {
      window.clearTimeout(entry.timer);
      entry.timer = null;
    }
    const el = entry.el;
    if (!el || !el.isConnected) return;
    el.classList.add('is-stack-out');
    window.setTimeout(() => el.remove(), STACK_FADE_MS);
  },

  clearStack() {
    for (const entry of this.stackBubbles) this.removeStackBubble(entry);
    this.stackBubbles = [];
  },

  /** 从宠物头顶往上摊：每个泡按自己的实际高度累积 bottom，横向/倾角按槽位抖动。 */
  layoutStack() {
    if (this.stackBubbles.length === 0) return;
    const stageH = this.el.clientHeight || (this.size * 9) / 16;
    // 与 .pet-bubble 的 bottom 公式同源：贴在宠物头顶那一档
    let bottom = stageH - this.size * 0.108;
    const gap = this.size * STACK_GAP_RATIO;
    this.stackBubbles.forEach((entry, slot) => {
      const jitter = STACK_JITTER[slot % STACK_JITTER.length];
      const dx = Math.round(this.size * jitter.dx * 100) / 100;
      entry.el.style.bottom = bottom + 'px';
      entry.el.style.transform =
        'translateX(calc(-50% + ' + dx + 'px)) rotate(' + jitter.rot + 'deg)';
      bottom += entry.el.offsetHeight + gap;
    });
  },
});
