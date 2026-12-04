/**
 * v2.1.3 局内打字系统（战场频道）
 * - 右侧面板：滚动聊天记录 + 输入框，Enter 发送 / Esc 关闭；
 * - 打开聊天时冻结战斗输入（由 onOpenChange 回调联动 InputManager.setEnabled）；
 * - 单挑联机：消息经 player:chat 走服务器转发；PvE/训练场：仅本地可见。
 */
export class ChatBox {
  constructor({ root, logEl, inputEl, sendBtn, onSend, canOpen, onOpenChange } = {}) {
    this.root = root;
    this.log = logEl;
    this.input = inputEl;
    this.onSend = onSend;
    this.canOpen = canOpen;
    this.onOpenChange = onOpenChange;
    this.isOpen = false;
    this._lines = 0;

    // 输入框内按键：Enter 发送 / Esc 关闭；阻止冒泡防止游戏层抢键
    this.input?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        const t = (this.input.value || '').trim().slice(0, 80);
        if (t) this.onSend?.(t);
        this._close();
      } else if (e.key === 'Escape') {
        this._close();
      }
    });
    this.input?.addEventListener('blur', () => {
      // 失焦但面板仍开着且非程序性关闭：视为放弃输入，自动收起
      if (this.isOpen) this._close();
    });
    sendBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      const t = (this.input.value || '').trim().slice(0, 80);
      if (t) this.onSend?.(t);
      this._close();
    });

    // 全局 T / Enter 开启聊天（游戏进行中、且焦点不在其它输入框）
    window.addEventListener('keydown', (e) => {
      if (this.isOpen) return;
      if (e.code !== 'Enter' && e.code !== 'KeyT') return;
      if (!this.canOpen?.()) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      this._open();
    });
  }

  _open() {
    if (this.isOpen) return;
    this.isOpen = true;
    this.root?.classList.remove('hidden', 'collapsed');
    if (this.input) this.input.value = '';
    this.onOpenChange?.(true);
    // 等战斗输入冻结后再聚焦，避免 InputManager 抢焦点
    setTimeout(() => { try { this.input?.focus(); } catch { /* ignore */ } }, 0);
  }

  _close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.input?.blur();
    // 收起成窄条（保留最近记录可见），不彻底隐藏
    this.root?.classList.add('collapsed');
    this.root?.classList.remove('hidden');
    this.onOpenChange?.(false);
  }

  /** 追加一条消息（self=自己 / sys=系统提示），超出 60 条自动裁剪，自动滚底 */
  push(name, text, self = false) {
    if (!this.log) return;
    const div = document.createElement('div');
    div.className = 'chat-line' + (self ? ' self' : '') + (name === null ? ' sys' : '');
    if (name === null) {
      div.textContent = String(text ?? '');
    } else {
      const n = document.createElement('span');
      n.className = 'chat-name';
      n.textContent = `${name}:`;
      div.appendChild(n);
      div.appendChild(document.createTextNode(String(text ?? '').slice(0, 120)));
    }
    this.log.appendChild(div);
    this._lines++;
    while (this._lines > 60 && this.log.firstChild) {
      this.log.removeChild(this.log.firstChild);
      this._lines--;
    }
    this.log.scrollTop = this.log.scrollHeight;
  }

  /** 系统提示（复活 / 对手离开等） */
  sys(text) { this.push(null, text, false); }

  /** 对局结束时强制收起 */
  forceClose() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.input?.blur();
    this.root?.classList.add('hidden');
    this.onOpenChange?.(false);
  }
}
