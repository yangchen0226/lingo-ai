import assert from 'assert';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { OVERLAY_PROTOCOL_VERSION, OVERLAY_SCRIPT_HASH, OVERLAY_SCRIPT_SOURCE } from './routes/gateway';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class FakeClassList {
  private set = new Set<string>();
  add(...names: string[]) { for (const n of names) if (n) this.set.add(n); }
  remove(...names: string[]) { for (const n of names) this.set.delete(n); }
  contains(name: string) { return this.set.has(name); }
  toggle(name: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.set.add(name); else this.set.delete(name);
    return next;
  }
  get length() { return this.set.size; }
  [Symbol.iterator]() { return this.set.values(); }
}

class FakeEl {
  tagName: string;
  nodeType = 1;
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  parentElement: FakeEl | null = null;
  attrs = new Map<string, string>();
  nsAttrs = new Map<string, string>();
  style: Record<string, any> = {
    cssText: '',
    setProperty(k: string, v: string) { this[k] = v; }
  };
  classList = new FakeClassList();
  listeners: Record<string, Array<(ev: any) => void>> = {};
  shadowRootRef: FakeEl | null = null;
  textContent = '';
  innerText = '';
  baseURI?: string;
  onclick: ((ev?: any) => void) | null = null;
  value = '';
  private _innerHTML = '';

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }

  get id() { return this.attrs.get('id') || ''; }
  set id(v: string) { this.attrs.set('id', v); }
  get className() { return Array.from(this.classList).join(' '); }
  set className(v: string) {
    this.classList = new FakeClassList();
    for (const part of String(v || '').split(/\s+/)) if (part) this.classList.add(part);
  }
  get innerHTML() { return this._innerHTML; }
  set innerHTML(v: string) {
    this._innerHTML = String(v || '');
    this.children = [];
    this.parseFragmentIds(this._innerHTML);
  }
  private parseFragmentIds(html: string) {
    const tagRe = /<([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(html)) !== null) {
      const attrs = m[2] || '';
      const idMatch = /\bid="([^"]+)"/i.exec(attrs);
      const clsMatch = /\bclass="([^"]+)"/i.exec(attrs);
      if (idMatch || clsMatch) {
        const el = new FakeEl(m[1]);
        if (idMatch) el.setAttribute('id', idMatch[1]);
        if (clsMatch) el.className = clsMatch[1];
        this.appendChild(el);
      }
    }
  }
  get isConnected() { return this.parentNode !== null || this.tagName === 'HTML'; }

  setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
  getAttribute(k: string) { return this.attrs.has(k) ? this.attrs.get(k)! : null; }
  hasAttribute(k: string) { return this.attrs.has(k); }
  removeAttribute(k: string) { this.attrs.delete(k); }
  setAttributeNS(ns: string, k: string, v: string) { this.nsAttrs.set(`${ns}|${k}`, String(v)); }
  getAttributeNS(ns: string, k: string) {
    const key = `${ns}|${k}`;
    return this.nsAttrs.has(key) ? this.nsAttrs.get(key)! : null;
  }

  appendChild(child: FakeEl) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeEl) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  contains(target: FakeEl | null): boolean {
    if (!target) return false;
    let cur: FakeEl | null = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  attachShadow(_init: { mode: 'closed' | 'open' }) {
    this.shadowRootRef = new FakeEl('#shadow-root');
    return this.shadowRootRef;
  }

  insertAdjacentHTML(_pos: string, html: string) {
    this._innerHTML += html;
    this.parseFragmentIds(html);
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 };
  }

  addEventListener(type: string, fn: (ev: any) => void) {
    (this.listeners[type] ||= []).push(fn);
  }

  removeEventListener(type: string, fn: (ev: any) => void) {
    const arr = this.listeners[type];
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  dispatchEvent(type: string, event: any) {
    for (const fn of [...(this.listeners[type] || [])]) {
      fn(event);
    }
  }

  private matchesSimple(sel: string): boolean {
    const trimmed = sel.trim();
    if (!trimmed) return false;
    if (trimmed === 'a[href]') return this.tagName === 'A' && this.hasAttribute('href');
    if (trimmed.startsWith('#')) return this.id === trimmed.slice(1);
    if (trimmed.startsWith('.')) return this.classList.contains(trimmed.slice(1));
    if (trimmed.includes('[')) {
      const m = /^([a-zA-Z0-9-]+)?\[([^\]]+)\]$/.exec(trimmed);
      if (!m) return false;
      if (m[1] && this.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
      const attrName = m[2].split('=')[0].replace(/\\/g, '');
      return this.hasAttribute(attrName) || (attrName === 'xlink:href' && Boolean(this.getAttributeNS('http://www.w3.org/1999/xlink', 'href')));
    }
    return this.tagName.toLowerCase() === trimmed.toLowerCase();
  }

  closest(selector: string): FakeEl | null {
    const parts = selector.split(',').map(s => s.trim());
    let cur: FakeEl | null = this;
    while (cur) {
      if (parts.some(p => cur!.matchesSimple(p))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const parts = selector.split(',').map(s => s.trim());
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        if (parts.some(p => child.matchesSimple(p))) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] || null;
  }
}

interface FrameOptions {
  url: string;
  slug?: string;
  version?: string;
  pagePath?: string;
  parentOrigin?: string;
  opaque?: boolean;
  watermark?: boolean;
  forcedBrand?: boolean;
  shareToolbar?: boolean;
  shareAiChat?: boolean;
  clean?: boolean;
  useInlineBoot?: boolean;
  parentFrame?: FrameHarness | MockWorkspaceParent | null;
  topFrame?: FrameHarness | MockWorkspaceParent | null;
  asyncMessages?: boolean;
}

interface MockWorkspaceParent {
  isWorkspace: true;
  origin: string;
  messages: Array<{ data: any; targetOrigin: string; source: any }>;
  assignCalls: string[];
  windowProxy: any;
}

function createWorkspaceParent(origin = 'https://workspace.example'): MockWorkspaceParent {
  const messages: Array<{ data: any; targetOrigin: string; source: any }> = [];
  const assignCalls: string[] = [];
  const ws: any = {
    location: {
      origin,
      pathname: '/workspace',
      search: '',
      hash: '',
      href: `${origin}/workspace`,
      assign(u: string) { assignCalls.push(u); }
    },
    postMessage(data: any, targetOrigin: string) {
      messages.push({ data, targetOrigin, source: null });
    }
  };
  ws.window = ws;
  ws.self = ws;
  ws.parent = ws;
  ws.top = ws;
  return { isWorkspace: true, origin, messages, assignCalls, windowProxy: ws };
}

class FrameHarness {
  docEl = new FakeEl('html');
  body = new FakeEl('body');
  head = new FakeEl('head');
  window: any;
  publicProxy: any;
  document: any;
  assignCalls: string[] = [];
  openCalls: Array<{ url: string; target: string; features: string }> = [];
  openReturnValue: any = {};
  winListeners: Record<string, Array<(ev: any) => void>> = {};
  mutationObservers: Array<{ cb: () => void; disconnected: boolean }> = [];
  activeIntervals = new Set<number>();
  clearedIntervals = new Set<number>();
  private nextIntervalId = 1;
  private activeTimeouts = new Set<ReturnType<typeof setTimeout>>();
  private opts: FrameOptions;
  private parsedUrl: URL;

  constructor(opts: FrameOptions) {
    this.opts = opts;
    this.parsedUrl = new URL(opts.url);
    this.docEl.appendChild(this.head);
    this.docEl.appendChild(this.body);

    const opaque = Boolean(opts.opaque);
    const loc = {
      origin: opaque ? 'null' : this.parsedUrl.origin,
      pathname: this.parsedUrl.pathname,
      search: this.parsedUrl.search,
      hash: this.parsedUrl.hash,
      href: this.parsedUrl.href,
      assign: (u: string) => {
        this.assignCalls.push(u);
      }
    };

    const self = this;
    const origHistoryPush = () => {};
    const origHistoryReplace = () => {};
    const win: any = {
      origin: opaque ? 'null' : this.parsedUrl.origin,
      location: loc,
      frames: [] as any[],
      innerWidth: 1200,
      innerHeight: 800,
      scrollX: 0,
      scrollY: 0,
      navigator: { language: 'zh-CN' },
      URL,
      URLSearchParams,
      Math,
      Date,
      Number,
      String,
      Boolean,
      Array,
      Object,
      RegExp,
      Set,
      Uint8Array,
      open: (url: string, target: string, features: string) => {
        this.openCalls.push({ url, target, features });
        return this.openReturnValue;
      },
      getComputedStyle: () => ({
        display: 'block', visibility: 'visible', opacity: '1', position: 'fixed',
        transform: 'none', clipPath: 'none', filter: 'none', zIndex: '2147483646',
        top: '0px', right: '0px', bottom: '0px', left: '0px'
      }),
      requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
      addEventListener: (type: string, fn: (ev: any) => void) => {
        (this.winListeners[type] ||= []).push(fn);
      },
      removeEventListener: (type: string, fn: (ev: any) => void) => {
        const list = this.winListeners[type];
        if (!list) return;
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
      postMessage: (data: any, targetOrigin: string, explicitSource?: any) => {
        const sender = explicitSource || this.window;
        const evOrigin = opaque ? 'null' : this.parsedUrl.origin;
        const deliver = () => {
          for (const fn of [...(this.winListeners.message || [])]) {
            fn({ data, origin: evOrigin, source: sender });
          }
        };
        if (opts.asyncMessages) {
          const t = setTimeout(() => { this.activeTimeouts.delete(t); deliver(); }, 0);
          this.activeTimeouts.add(t);
        } else {
          deliver();
        }
      },
      history: { pushState: origHistoryPush, replaceState: origHistoryReplace }
    };
    win.window = win;
    win.self = win;
    (this as any).origHistoryPush = origHistoryPush;
    (this as any).origHistoryReplace = origHistoryReplace;

    // Cross-frame view of this window (simulating opaque SecurityError when opaque=true)
    const makeProxy = (targetWin: any, fromOpaque: boolean) => {
      const bindPostMessage = (senderWin: any) => (data: any, targetOrigin: string) => {
        if (targetWin === win) {
          // Deliver into `this` with `ev.source` set to the caller's proxy/window
          const deliver = () => {
            const evOrigin = fromOpaque ? 'null' : this.parsedUrl.origin;
            for (const fn of [...(this.winListeners.message || [])]) {
              fn({ data, origin: evOrigin, source: senderWin });
            }
          };
          if (opts.asyncMessages) {
            const t = setTimeout(() => { this.activeTimeouts.delete(t); deliver(); }, 0);
            this.activeTimeouts.add(t);
          } else {
            deliver();
          }
        }
      };
      return { win: targetWin, bindPostMessage };
    };
    void makeProxy;

    // Wire parent/top references and register direct child in parent.frames
    if (!opts.parentFrame) {
      win.parent = win;
      win.top = win;
    } else if ('isWorkspace' in opts.parentFrame) {
      win.parent = opts.parentFrame.windowProxy;
      win.top = opts.topFrame && 'isWorkspace' in opts.topFrame
        ? opts.topFrame.windowProxy
        : opts.parentFrame.windowProxy;
    } else {
      const parentHarness = opts.parentFrame;
      if (opaque) {
        const { parentProxy, childHandle } = this.createOpaquePair(parentHarness);
        win.parent = parentProxy;
        parentHarness.window.frames.push(childHandle);
        (this as any).childHandleForParent = childHandle;
      } else {
        const parentProxy = this.createSameOriginParentProxy(parentHarness, win);
        win.parent = parentProxy;
        parentHarness.window.frames.push(win);
        (this as any).childHandleForParent = win;
      }
      if (!opts.topFrame) {
        win.top = parentHarness.window.top === parentHarness.window
          ? win.parent
          : (opaque ? this.createOpaqueProxyFromWindow(parentHarness.window.top) : parentHarness.window.top);
      } else if ('isWorkspace' in opts.topFrame) {
        win.top = opts.topFrame.windowProxy;
      } else {
        win.top = opaque ? this.createOpaqueProxyFromWindow(opts.topFrame.window) : opts.topFrame.window;
      }
    }

    this.window = win;
    this.publicProxy = win;

    const scriptEl = new FakeEl('script');
    scriptEl.setAttribute('data-project-id', 'proj-1');
    scriptEl.setAttribute('data-lingo-slug', opts.slug || 'demo');
    scriptEl.setAttribute('data-version', opts.version || '1');
    scriptEl.setAttribute('data-page', opts.pagePath || 'index.html');
    scriptEl.setAttribute('data-parent-origin', opts.parentOrigin || '');
    scriptEl.setAttribute('data-watermark', opts.watermark ? '1' : '0');
    scriptEl.setAttribute('data-forced-brand', opts.forcedBrand ? '1' : '0');
    scriptEl.setAttribute('data-share-toolbar', opts.shareToolbar === false ? '0' : '1');
    scriptEl.setAttribute('data-share-ai-chat', opts.shareAiChat === false ? '0' : '1');
    scriptEl.setAttribute('data-clean', opts.clean ? '1' : '0');
    if (opts.useInlineBoot) {
      Object.defineProperty(win, '__lingoOverlayBoot', {
        value: Object.freeze({
          projectId: 'proj-1',
          slug: opts.slug || 'demo',
          version: opts.version || '1',
          pagePath: opts.pagePath || 'index.html',
          parentOrigin: opts.parentOrigin || '',
          watermark: Boolean(opts.watermark),
          forcedBrand: Boolean(opts.forcedBrand),
          shareToolbar: opts.shareToolbar !== false,
          shareAiChat: opts.shareAiChat !== false,
          clean: Boolean(opts.clean),
          watermarkText: 'Lingo AI',
          guardInterval: 1000
        }),
        writable: false,
        configurable: false
      });
      Object.defineProperty(win, '__LINGO_OVERLAY_MOUNTED__', { value: true, writable: false, configurable: false });
      Object.defineProperty(win, '__LINGO_PROTO_SLUG__', { value: opts.slug || 'demo', writable: false, configurable: false });
      Object.defineProperty(win, '__LINGO_OVERLAY_VERSION__', { value: OVERLAY_PROTOCOL_VERSION, writable: false, configurable: false });
    }

    this.document = {
      documentElement: this.docEl,
      head: this.head,
      body: this.body,
      title: `Page ${opts.pagePath || 'index.html'}`,
      baseURI: this.parsedUrl.href,
      currentScript: scriptEl,
      createElement: (tag: string) => new FakeEl(tag),
      querySelector: (sel: string) => this.docEl.querySelector(sel),
      querySelectorAll: (sel: string) => this.docEl.querySelectorAll(sel),
      addEventListener: (type: string, fn: (ev: any) => void) => this.docEl.addEventListener(type, fn),
      removeEventListener: (type: string, fn: (ev: any) => void) => this.docEl.removeEventListener(type, fn),
      elementsFromPoint: () => [this.body],
      elementFromPoint: () => this.body
    };
  }

  private createSameOriginParentProxy(targetHarness: FrameHarness, childWin: any): any {
    const self = this;
    let proxy: any;
    proxy = new Proxy(targetHarness.window, {
      get(target, prop) {
        if (prop === 'postMessage') {
          return (data: any, _targetOrigin: string) => {
            const deliver = () => {
              for (const fn of [...(targetHarness.winListeners.message || [])]) {
                fn({ data, origin: self.parsedUrl.origin, source: childWin });
              }
            };
            if (self.opts.asyncMessages) {
              const t = setTimeout(() => { self.activeTimeouts.delete(t); deliver(); }, 0);
              self.activeTimeouts.add(t);
            } else {
              deliver();
            }
          };
        }
        return (target as any)[prop];
      }
    });
    // Also wrap childWin.postMessage so messages sent FROM parent TO child arrive with ev.source === proxy (childWin.parent)
    const origChildPost = childWin.postMessage;
    childWin.postMessage = (data: any, targetOrigin: string, explicitSource?: any) => {
      return origChildPost(data, targetOrigin, explicitSource || proxy);
    };
    return proxy;
  }

  private createOpaquePair(targetHarness: FrameHarness): { parentProxy: any; childHandle: any } {
    const self = this;
    let parentProxy: any;
    const childHandle = {
      postMessage(replyData: any, _replyOrigin: string) {
        const deliverReply = () => {
          for (const fn of [...(self.winListeners.message || [])]) {
            // ev.source === window.parent (the proxy)
            fn({ data: replyData, origin: 'null', source: parentProxy });
          }
        };
        if (self.opts.asyncMessages) {
          const t = setTimeout(() => { self.activeTimeouts.delete(t); deliverReply(); }, 0);
          self.activeTimeouts.add(t);
        } else {
          deliverReply();
        }
      }
    };
    parentProxy = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'postMessage') {
          return (data: any, _targetOrigin: string) => {
            const deliver = () => {
              for (const fn of [...(targetHarness.winListeners.message || [])]) {
                fn({ data, origin: 'null', source: childHandle });
              }
            };
            if (self.opts.asyncMessages) {
              const t = setTimeout(() => { self.activeTimeouts.delete(t); deliver(); }, 0);
              self.activeTimeouts.add(t);
            } else {
              deliver();
            }
          };
        }
        if (prop === 'window' || prop === 'self') return parentProxy;
        if (prop === 'parent') return targetHarness.window.parent === targetHarness.window ? parentProxy : self.createOpaqueProxyFromWindow(targetHarness.window.parent);
        if (prop === 'top') return targetHarness.window.top === targetHarness.window ? parentProxy : self.createOpaqueProxyFromWindow(targetHarness.window.top);
        const err = new Error(`Blocked a frame with origin "null" from accessing property "${String(prop)}"`);
        err.name = 'SecurityError';
        throw err;
      }
    });
    return { parentProxy, childHandle };
  }

  private createOpaqueProxyFromWindow(rawWin: any): any {
    const proxy: any = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'postMessage') {
          return (data: any, targetOrigin: string) => rawWin.postMessage(data, targetOrigin);
        }
        if (prop === 'window' || prop === 'self') return proxy;
        const err = new Error(`Blocked opaque frame access to "${String(prop)}"`);
        err.name = 'SecurityError';
        throw err;
      }
    });
    return proxy;
  }

  runOverlay() {
    const self = this;
    class FakeMutationObserver {
      private record: { cb: () => void; disconnected: boolean };
      constructor(cb: () => void) {
        this.record = { cb, disconnected: false };
        self.mutationObservers.push(this.record);
      }
      observe() {}
      disconnect() { this.record.disconnected = true; }
    }

    const sandbox: any = {
      window: this.window,
      document: this.document,
      history: this.window.history,
      URL,
      URLSearchParams,
      Uint8Array,
      MutationObserver: FakeMutationObserver,
      ResizeObserver: undefined,
      fetch: async () => ({ ok: true, json: async () => ({ pins: [], requirements: [] }) }),
      setTimeout: (cb: () => void, ms?: number) => {
        const t = setTimeout(() => { this.activeTimeouts.delete(t); cb(); }, ms);
        this.activeTimeouts.add(t);
        return t;
      },
      clearTimeout: (t: any) => {
        this.activeTimeouts.delete(t);
        clearTimeout(t);
      },
      setInterval: (_cb: () => void, _ms?: number) => {
        const id = this.nextIntervalId++;
        this.activeIntervals.add(id);
        return id;
      },
      clearInterval: (id: number) => {
        this.activeIntervals.delete(id);
        this.clearedIntervals.add(id);
      },
      console
    };
    vm.runInContext(OVERLAY_SCRIPT_SOURCE, vm.createContext(sandbox));
  }

  click(target: any, extra: Record<string, any> = {}) {
    const ev = {
      target,
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
      ...extra
    };
    this.docEl.dispatchEvent('click', ev);
    return ev;
  }

  keydown(extra: Record<string, any>) {
    const ev = {
      key: '',
      metaKey: false,
      ctrlKey: false,
      defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      ...extra
    };
    for (const fn of [...(this.winListeners.keydown || [])]) fn(ev);
    return ev;
  }

  sendMessage(data: any, opts: { origin?: string; source?: any } = {}) {
    const origin = opts.origin !== undefined ? opts.origin : (this.opts.opaque ? 'null' : this.parsedUrl.origin);
    const source = opts.source !== undefined ? opts.source : {};
    for (const fn of [...(this.winListeners.message || [])]) {
      fn({ data, origin, source });
    }
  }

  guardRootCount(): number {
    return this.docEl.querySelectorAll('lingo-guard-root').length;
  }

  shadowRoot(): FakeEl | null {
    return this.docEl.querySelector('lingo-guard-root')?.shadowRootRef || null;
  }

  dispose() {
    for (const t of this.activeTimeouts) clearTimeout(t);
    this.activeTimeouts.clear();
  }
}

function testSourceContract() {
  // 1. Valid JS syntax
  new Function(OVERLAY_SCRIPT_SOURCE);
  assert.strictEqual(OVERLAY_PROTOCOL_VERSION, 'lingo-overlay-2');
  assert.match(OVERLAY_SCRIPT_HASH, /^[a-f0-9]{12}$/);

  // 2. Protocol markers & messages present
  for (const token of [
    '__LINGO_OVERLAY_MOUNTED__',
    '__LINGO_PROTO_SLUG__',
    '__LINGO_OVERLAY_VERSION__',
    'LINGO_PROTO_HELLO',
    'LINGO_PROTO_HELLO_ACK',
    'LINGO_PROTO_NAVIGATE',
    'LINGO_PROTO_RELAY',
    'findProtoRoot',
    'installLinkInterceptor',
    'teardownRootUi'
  ]) {
    assert.ok(OVERLAY_SCRIPT_SOURCE.includes(token), `OVERLAY_SCRIPT_SOURCE missing ${token}`);
  }

  // 3. Link interceptor MUST be installed before child early return
  const installCallIdx = OVERLAY_SCRIPT_SOURCE.indexOf('installLinkInterceptor();');
  const childReturnIdx = OVERLAY_SCRIPT_SOURCE.indexOf('if (sameOriginChild) return;');
  assert.ok(installCallIdx > 0 && childReturnIdx > installCallIdx, 'installLinkInterceptor() must run before sameOriginChild early return');

  // 4. CSP sandbox MUST NOT be weakened with top-navigation or popups-escape flags
  assert.doesNotMatch(OVERLAY_SCRIPT_SOURCE, /allow-top-navigation|allow-popups-to-escape-sandbox/);
  const gatewaySrc = fs.readFileSync(path.resolve(__dirname, 'routes/gateway.ts'), 'utf8');
  const sandboxBlock = gatewaySrc.slice(gatewaySrc.indexOf('async function applySandboxHeaders'), gatewaySrc.indexOf('function isFileSafeRelativePath'));
  assert.doesNotMatch(sandboxBlock, /allow-top-navigation|allow-popups-to-escape-sandbox/);

  // 5. inlineBootScript sets all 3 protocol markers
  const inlineBootLine = gatewaySrc.slice(gatewaySrc.indexOf('const inlineBootScript'), gatewaySrc.indexOf('const overlayAttrs'));
  for (const marker of ['__LINGO_OVERLAY_MOUNTED__', '__LINGO_PROTO_SLUG__', '__LINGO_OVERLAY_VERSION__']) {
    assert.ok(inlineBootLine.includes(marker), `inlineBootScript must define ${marker}`);
  }

  console.log('  ✓ 1. Source contract: protocol markers, early link interceptor, unchanged CSP sandbox');
}

function testStandaloneRootInterception() {
  const root = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    watermark: true,
    shareToolbar: true
  });
  try {
    root.runOverlay();
    assert.strictEqual(root.window.__LINGO_OVERLAY_MOUNTED__, true);
    assert.strictEqual(root.window.__LINGO_PROTO_SLUG__, 'demo');
    assert.strictEqual(root.window.__LINGO_OVERLAY_VERSION__, 'lingo-overlay-2');
    assert.strictEqual(root.guardRootCount(), 1);

    // Relative target="_top" link with hash
    const a1 = new FakeEl('a');
    a1.setAttribute('href', 'pv/index.html#ios/memory/memory');
    a1.setAttribute('target', '_top');
    root.body.appendChild(a1);
    const ev1 = root.click(a1);
    assert.strictEqual(ev1.defaultPrevented, true);
    assert.deepStrictEqual(root.assignCalls, ['https://preview.newpm.ai/s/demo/__v1/pv/index.html#ios/memory/memory']);

    // Click on text node inside <a>
    const textNode = { nodeType: 3, parentElement: a1 };
    const evText = root.click(textNode);
    assert.strictEqual(evText.defaultPrevented, true);
    assert.strictEqual(root.assignCalls.length, 2);

    // SVG <a xlink:href="..." target="_top">
    const svgA = new FakeEl('a');
    svgA.setAttributeNS('http://www.w3.org/1999/xlink', 'href', 'pv/svg.html');
    svgA.setAttribute('target', '_top');
    root.body.appendChild(svgA);
    const evSvg = root.click(svgA);
    assert.strictEqual(evSvg.defaultPrevented, true);
    assert.strictEqual(root.assignCalls[2], 'https://preview.newpm.ai/s/demo/__v1/pv/svg.html');

    // Hash-only same-doc target="_top" updates location.hash without reload
    const aHash = new FakeEl('a');
    aHash.setAttribute('href', '#section-2');
    aHash.setAttribute('target', '_top');
    root.body.appendChild(aHash);
    const beforeAssignCount = root.assignCalls.length;
    const evHash = root.click(aHash);
    assert.strictEqual(evHash.defaultPrevented, true);
    assert.strictEqual(root.window.location.hash, '#section-2');
    assert.strictEqual(root.assignCalls.length, beforeAssignCount, 'hash-only same-doc navigation must not call location.assign');

    // External link with target="_top" opens _blank with noopener,noreferrer (noopener returns null per HTML spec; no false toast)
    const aExt = new FakeEl('a');
    aExt.setAttribute('href', 'https://example.com/docs');
    aExt.setAttribute('target', '_top');
    root.body.appendChild(aExt);
    root.openReturnValue = null;
    const evExt = root.click(aExt);
    assert.strictEqual(evExt.defaultPrevented, true);
    assert.deepStrictEqual(root.openCalls, [{ url: 'https://example.com/docs', target: '_blank', features: 'noopener,noreferrer' }]);
    assert.strictEqual(root.assignCalls.length, beforeAssignCount);
    assert.strictEqual(root.shadowRoot()?.querySelector('.ov-toast'), null, 'noopener null return must not show false blocked-popup toast');

    // <base href="https://evil.example/s/demo/"> MUST NOT widen trustedOrigin!
    const prevBase = root.document.baseURI;
    root.document.baseURI = 'https://evil.example/s/demo/index.html';
    const aBasePoison = new FakeEl('a');
    aBasePoison.setAttribute('href', 'phish.html');
    aBasePoison.setAttribute('target', '_top');
    root.body.appendChild(aBasePoison);
    const openBeforePoison = root.openCalls.length;
    root.click(aBasePoison);
    assert.strictEqual(root.assignCalls.length, beforeAssignCount, 'poisoned <base> link must not navigate preview root');
    assert.strictEqual(root.openCalls.length, openBeforePoison + 1, 'poisoned <base> link must be treated as external');
    assert.strictEqual(root.openCalls[root.openCalls.length - 1].url, 'https://evil.example/s/demo/phish.html');
    root.document.baseURI = prevBase;

    // Unversioned /s/demo/... absolute link stays pinned to active /s/demo/__v1/ mount
    const aAbs = new FakeEl('a');
    aAbs.setAttribute('href', '/s/demo/pv/pinned.html#tab1');
    aAbs.setAttribute('target', '_top');
    root.body.appendChild(aAbs);
    root.click(aAbs);
    assert.strictEqual(root.assignCalls[root.assignCalls.length - 1], 'https://preview.newpm.ai/s/demo/__v1/pv/pinned.html#tab1');
    const beforeNonInterceptCount = root.assignCalls.length;

    // Non-intercepted cases: _self, _blank, no target, download, modifiers, non-primary button, mailto, already defaultPrevented
    const nonInterceptTargets: Array<[FakeEl, Record<string, any>?]> = [];
    for (const t of ['_self', '_blank', '']) {
      const a = new FakeEl('a');
      a.setAttribute('href', 'pv/other.html');
      if (t) a.setAttribute('target', t);
      nonInterceptTargets.push([a]);
    }
    const aDownload = new FakeEl('a');
    aDownload.setAttribute('href', 'pv/report.pdf');
    aDownload.setAttribute('target', '_top');
    aDownload.setAttribute('download', '');
    nonInterceptTargets.push([aDownload]);

    const aMailto = new FakeEl('a');
    aMailto.setAttribute('href', 'mailto:test@example.com');
    aMailto.setAttribute('target', '_top');
    nonInterceptTargets.push([aMailto]);

    for (const mod of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      nonInterceptTargets.push([a1, mod]);
    }

    const openBefore = root.openCalls.length;
    for (const [el, extra] of nonInterceptTargets) {
      const ev = root.click(el, extra);
      assert.strictEqual(ev.defaultPrevented, false, `Must not hijack ${el.getAttribute('target') || 'no-target'} ${JSON.stringify(extra || {})}`);
    }
    assert.strictEqual(root.assignCalls.length, beforeNonInterceptCount);
    assert.strictEqual(root.openCalls.length, openBefore);

    // Already defaultPrevented by prototype onclick handler -> not hijacked
    const evPrevented = root.click(a1, { defaultPrevented: true });
    assert.strictEqual(evPrevented.defaultPrevented, true);
    assert.strictEqual(root.assignCalls.length, beforeNonInterceptCount);

    // Pin mode enabled -> link interceptor yields to pin mode
    const pinBtn = root.shadowRoot()!.querySelector('#pinBtn')!;
    assert.ok(pinBtn && typeof pinBtn.onclick === 'function');
    pinBtn.onclick!();
    const evInPin = root.click(a1);
    // Note: in FakeEl document click listener order, capture/bubble isn't split, so test pinMode directly prevents assignCalls
    assert.strictEqual(root.assignCalls.length, beforeNonInterceptCount, 'link interceptor must not navigate while pinMode is active');
    void evInPin;
  } finally {
    root.dispose();
  }
  console.log('  ✓ 2. Standalone root: _top/_parent, SVG/text target, hash-only, external popup, non-hijack guards');
}

function testWorkspaceEmbedPreservesQueryAndNeverNavigatesTop() {
  const workspace = createWorkspaceParent('https://lingo.newpm.ai');
  const root = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/index.html?embed=1&vid=v-42',
    slug: 'demo',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: workspace,
    topFrame: workspace,
    watermark: true,
    forcedBrand: true
  });
  try {
    root.runOverlay();
    assert.strictEqual(root.guardRootCount(), 1);

    const a = new FakeEl('a');
    a.setAttribute('href', 'pv/index.html#ios/memory/memory');
    a.setAttribute('target', '_top');
    root.body.appendChild(a);
    const ev = root.click(a);

    assert.strictEqual(ev.defaultPrevented, true);
    assert.deepStrictEqual(root.assignCalls, ['https://preview.newpm.ai/s/demo/__v1/pv/index.html?embed=1&vid=v-42#ios/memory/memory']);
    assert.deepStrictEqual(workspace.assignCalls, [], 'Workspace window.top must NEVER be navigated');

    // Existing query params are kept alongside embed & vid
    const aQuery = new FakeEl('a');
    aQuery.setAttribute('href', 'pv/detail.html?tab=overview#top');
    aQuery.setAttribute('target', '_parent');
    root.body.appendChild(aQuery);
    root.click(aQuery);
    assert.strictEqual(root.assignCalls[1], 'https://preview.newpm.ai/s/demo/__v1/pv/detail.html?tab=overview&embed=1&vid=v-42#top');
  } finally {
    root.dispose();
  }
  console.log('  ✓ 3. Workspace embed: preserves ?embed=1 & ?vid, navigates prototype root only, never window.top');
}

function testMultiLevelSameOriginNesting(useInlineBoot: boolean) {
  const workspace = createWorkspaceParent('https://lingo.newpm.ai');
  const depth0 = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/index.html?embed=1',
    slug: 'demo',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: workspace,
    topFrame: workspace,
    watermark: true,
    forcedBrand: true,
    useInlineBoot
  });
  depth0.runOverlay();

  const depth1 = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/pv/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'pv/index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: depth0,
    topFrame: workspace,
    watermark: true,
    forcedBrand: true,
    useInlineBoot
  });
  depth1.runOverlay();

  const depth2 = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/admin/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'admin/index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: depth1,
    topFrame: workspace,
    watermark: true,
    forcedBrand: true,
    useInlineBoot
  });
  depth2.runOverlay();

  // Cross-project child frame embedded under depth0 must NOT be treated as child of 'demo'
  const otherProj = new FrameHarness({
    url: 'https://preview.newpm.ai/s/other-slug/__v1/index.html',
    slug: 'other-slug',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: depth0,
    topFrame: workspace,
    watermark: true,
    useInlineBoot
  });
  otherProj.runOverlay();

  try {
    // Dedup assertion: only depth0 mounts lingo-guard-root (count === 1 total across depth0/1/2)
    assert.strictEqual(depth0.guardRootCount(), 1, 'depth0 root must mount overlay');
    assert.ok(depth0.shadowRoot()?.querySelector('.wm'), 'depth0 root must render watermark');
    assert.ok(depth0.shadowRoot()?.querySelector('.dock'), 'depth0 root must render forcedBrand');
    assert.strictEqual(depth1.guardRootCount(), 0, 'depth1 same-origin child must NOT mount lingo-guard-root');
    assert.strictEqual(depth2.guardRootCount(), 0, 'depth2 same-origin grandchild must NOT mount lingo-guard-root');
    assert.strictEqual(depth0.guardRootCount() + depth1.guardRootCount() + depth2.guardRootCount(), 1);
    assert.strictEqual(otherProj.guardRootCount(), 1, 'different project slug must not match ancestor');

    // Click target="_top" to same doc with hash inside depth2 -> updates depth0 hash without reload
    const aTopHash = new FakeEl('a');
    aTopHash.setAttribute('href', '../index.html#home');
    aTopHash.setAttribute('target', '_top');
    depth2.body.appendChild(aTopHash);
    const evTopHash = depth2.click(aTopHash);
    assert.strictEqual(evTopHash.defaultPrevented, true);
    assert.strictEqual(depth0.window.location.hash, '#home');
    assert.deepStrictEqual(depth0.assignCalls, [], 'same-doc hash target="_top" must update hash without reload');

    // Click target="_top" to another page inside depth2 -> navigates depth0 (protoRoot), preserving ?embed=1
    const aTop = new FakeEl('a');
    aTop.setAttribute('href', '../pv/home.html#ios');
    aTop.setAttribute('target', '_top');
    depth2.body.appendChild(aTop);
    const evTop = depth2.click(aTop);
    assert.strictEqual(evTop.defaultPrevented, true);
    assert.deepStrictEqual(depth0.assignCalls, ['https://preview.newpm.ai/s/demo/__v1/pv/home.html?embed=1#ios']);
    assert.deepStrictEqual(depth1.assignCalls, []);
    assert.deepStrictEqual(workspace.assignCalls, []);

    // Click target="_parent" inside depth2 -> navigates depth1 (immediate parent frame)
    const aParent = new FakeEl('a');
    aParent.setAttribute('href', 'other.html');
    aParent.setAttribute('target', '_parent');
    depth2.body.appendChild(aParent);
    const evParent = depth2.click(aParent);
    assert.strictEqual(evParent.defaultPrevented, true);
    assert.deepStrictEqual(depth1.assignCalls, ['https://preview.newpm.ai/s/demo/__v1/admin/other.html']);
    assert.strictEqual(depth0.assignCalls.length, 1, 'depth0 must not be navigated by depth2 target="_parent"');

    // Cmd+J in depth2 relays LINGO_OPEN_REVIEW through depth0 to workspace with exact parentTarget
    const beforeWsMsgs = workspace.messages.length;
    const keyEv = depth2.keydown({ key: 'j', metaKey: true });
    assert.strictEqual(keyEv.defaultPrevented, true);
    const relayed = workspace.messages.slice(beforeWsMsgs).find(m => m.data?.type === 'LINGO_OPEN_REVIEW');
    assert.ok(relayed, 'depth2 Cmd+J must relay LINGO_OPEN_REVIEW to workspace');
    assert.strictEqual(relayed!.targetOrigin, 'https://lingo.newpm.ai');
  } finally {
    depth0.dispose();
    depth1.dispose();
    depth2.dispose();
    otherProj.dispose();
  }
  console.log(`  ✓ 4${useInlineBoot ? 'a' : 'b'}. Same-origin 3-level nesting (${useInlineBoot ? 'public/inlineBoot' : 'passcode/no-inlineBoot'}): single overlay, _top -> root, _parent -> depth1, Cmd+J relay`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500, label = 'condition') {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await sleep(5);
  }
}

async function testDeferredParentStartupRace() {
  const workspace = createWorkspaceParent('https://lingo.newpm.ai');
  // Root has inlineBoot markers already set, but its deferred /__lingo_overlay.js has NOT run yet!
  const depth0 = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/index.html?embed=1',
    slug: 'demo',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: workspace,
    topFrame: workspace,
    useInlineBoot: true,
    asyncMessages: true
  });
  const depth1 = new FrameHarness({
    url: 'https://preview.newpm.ai/s/demo/__v1/pv/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'pv/index.html',
    parentOrigin: 'https://lingo.newpm.ai',
    parentFrame: depth0,
    topFrame: workspace,
    useInlineBoot: true,
    asyncMessages: true
  });
  try {
    // Child runs BEFORE parent's deferred overlay script!
    depth1.runOverlay();
    assert.strictEqual(depth1.guardRootCount(), 0, 'child detects inlineBoot marker and skips duplicate UI');
    const a = new FakeEl('a');
    a.setAttribute('href', '../pv/target.html#queued');
    a.setAttribute('target', '_top');
    depth1.body.appendChild(a);
    const ev = depth1.click(a);
    assert.strictEqual(ev.defaultPrevented, true);
    assert.deepStrictEqual(depth0.assignCalls, [], 'navigation is queued while parent listener is not yet ready');

    // Now parent's deferred overlay runs -> broadcasts LINGO_PROTO_PARENT_READY -> child flushes queued navigation!
    depth0.runOverlay();
    await waitFor(() => depth0.assignCalls.length === 1, 1000, 'deferred parent navigation flush');
    assert.deepStrictEqual(depth0.assignCalls, ['https://preview.newpm.ai/s/demo/__v1/pv/target.html?embed=1#queued']);
  } finally {
    depth0.dispose();
    depth1.dispose();
  }
  console.log('  ✓ 6. Deferred parent startup race: child queues target="_top" and flushes on PARENT_READY');
}

async function testMultiLevelOpaqueOriginNesting() {
  const workspace = createWorkspaceParent('https://workspace.example');
  const depth0 = new FrameHarness({
    url: 'https://lingo.newpm.ai/s/demo/index.html?embed=1',
    slug: 'demo',
    version: '1',
    pagePath: 'index.html',
    parentOrigin: 'https://workspace.example',
    opaque: true,
    watermark: true,
    forcedBrand: true,
    parentFrame: workspace,
    topFrame: workspace,
    asyncMessages: true
  });
  depth0.runOverlay();

  const depth1 = new FrameHarness({
    url: 'https://lingo.newpm.ai/s/demo/pv/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'pv/index.html',
    parentOrigin: 'https://workspace.example',
    opaque: true,
    watermark: true,
    forcedBrand: true,
    parentFrame: depth0,
    topFrame: workspace,
    asyncMessages: true
  });
  depth1.runOverlay();

  const depth2 = new FrameHarness({
    url: 'https://lingo.newpm.ai/s/demo/admin/index.html',
    slug: 'demo',
    version: '1',
    pagePath: 'admin/index.html',
    parentOrigin: 'https://workspace.example',
    opaque: true,
    watermark: true,
    forcedBrand: true,
    parentFrame: depth1,
    topFrame: workspace,
    asyncMessages: true
  });
  depth2.runOverlay();

  try {
    // Initially optimistic mount on all 3 frames before async HELLO -> ACK completes
    assert.strictEqual(depth0.guardRootCount(), 1);
    assert.strictEqual(depth1.guardRootCount(), 1);
    assert.strictEqual(depth2.guardRootCount(), 1);

    // Wait deterministically for async HELLO -> ACK teardown
    await waitFor(() => depth1.guardRootCount() === 0 && depth2.guardRootCount() === 0, 1000, 'opaque ACK teardown');

    // Spoofed ACK on depth0 (wrong source/nonce) must NOT tear down depth0
    depth0.sendMessage({ type: 'LINGO_PROTO_HELLO_ACK', slug: 'demo', v: OVERLAY_PROTOCOL_VERSION, nonce: 'forged' }, { origin: 'null', source: {} });
    assert.strictEqual(depth0.guardRootCount(), 1, 'depth0 root must remain mounted after forged ACK');

    // Depth1 & depth2 must have torn down their duplicate lingo-guard-root, observers, repair timers, and history wrappers
    assert.strictEqual(depth0.guardRootCount() + depth1.guardRootCount() + depth2.guardRootCount(), 1);
    assert.strictEqual(depth1.activeIntervals.size, 0, 'depth1 repairTimer must be cleared on teardown');
    assert.strictEqual(depth2.activeIntervals.size, 0, 'depth2 repairTimer must be cleared on teardown');
    assert.ok(depth1.mutationObservers.every(o => o.disconnected), 'depth1 guardObserver must be disconnected');
    assert.ok(depth2.mutationObservers.every(o => o.disconnected), 'depth2 guardObserver must be disconnected');
    assert.strictEqual(depth1.window.history.pushState, (depth1 as any).origHistoryPush, 'teardown must restore history.pushState');
    assert.strictEqual(depth1.window.history.replaceState, (depth1 as any).origHistoryReplace, 'teardown must restore history.replaceState');

    // Even if a stale MutationObserver callback fires after teardown, host is NOT re-appended
    for (const o of depth1.mutationObservers) o.cb();
    assert.strictEqual(depth1.guardRootCount(), 0, 'repairHost must not re-append host after teardown');

    // Click target="_top" to same doc hash inside depth2 -> relays to depth0 and updates hash without reload
    const aTopHash = new FakeEl('a');
    aTopHash.setAttribute('href', '../index.html#opaque-hash');
    aTopHash.setAttribute('target', '_top');
    depth2.body.appendChild(aTopHash);
    depth2.click(aTopHash);
    await waitFor(() => depth0.window.location.hash === '#opaque-hash', 1000, 'opaque hash relay');
    assert.deepStrictEqual(depth0.assignCalls, []);

    // Click target="_top" to another page inside depth2 -> relays depth2 -> depth1 -> depth0 and preserves ?embed=1
    const aTop = new FakeEl('a');
    aTop.setAttribute('href', '../pv/overview.html#opaque-ok');
    aTop.setAttribute('target', '_top');
    depth2.body.appendChild(aTop);
    const evTop = depth2.click(aTop);
    assert.strictEqual(evTop.defaultPrevented, true);
    await waitFor(() => depth0.assignCalls.length === 1, 1000, 'opaque 3-hop navigate');
    assert.deepStrictEqual(depth0.assignCalls, ['https://lingo.newpm.ai/s/demo/pv/overview.html?embed=1#opaque-ok']);
    assert.deepStrictEqual(depth1.assignCalls, []);
    assert.deepStrictEqual(workspace.assignCalls, []);

    // Click target="_parent" inside depth2 -> navigates depth1 itself, NOT depth0
    const aParent = new FakeEl('a');
    aParent.setAttribute('href', 'other.html');
    aParent.setAttribute('target', '_parent');
    depth2.body.appendChild(aParent);
    depth2.click(aParent);
    await waitFor(() => depth1.assignCalls.length === 1, 1000, 'opaque _parent navigate');
    assert.deepStrictEqual(depth1.assignCalls, ['https://lingo.newpm.ai/s/demo/admin/other.html']);
    assert.strictEqual(depth0.assignCalls.length, 1);

    // Unrelated sender (NOT in window.frames) MUST be rejected for both NAVIGATE and RELAY!
    const assignsBefore = depth0.assignCalls.length;
    const wsBeforeUnauth = workspace.messages.length;
    const unrelatedWindow = { postMessage() {} };
    depth0.sendMessage({ type: 'LINGO_PROTO_NAVIGATE', slug: 'demo', v: OVERLAY_PROTOCOL_VERSION, url: 'https://lingo.newpm.ai/s/demo/hijack.html' }, { origin: 'null', source: unrelatedWindow });
    depth0.sendMessage({ type: 'LINGO_PROTO_RELAY', slug: 'demo', v: OVERLAY_PROTOCOL_VERSION, payload: { type: 'LINGO_OPEN_REVIEW' } }, { origin: 'null', source: unrelatedWindow });
    await sleep(15);
    assert.strictEqual(depth0.assignCalls.length, assignsBefore, 'unrelated sender NAVIGATE must be rejected');
    assert.strictEqual(workspace.messages.length, wsBeforeUnauth, 'unrelated sender RELAY must be rejected');

    // Out-of-scope LINGO_PROTO_NAVIGATE from an authorized child MUST still be rejected
    const childSrc = (depth1 as any).childHandleForParent;
    for (const badUrl of [
      'https://evil.example/phish',
      'https://lingo.newpm.ai/s/other-slug/index.html',
      'javascript:alert(1)'
    ]) {
      depth0.sendMessage({ type: 'LINGO_PROTO_NAVIGATE', slug: 'demo', v: OVERLAY_PROTOCOL_VERSION, url: badUrl }, { origin: 'null', source: childSrc });
    }
    depth0.sendMessage({ type: 'LINGO_PROTO_NAVIGATE', slug: 'other', v: OVERLAY_PROTOCOL_VERSION, url: 'https://lingo.newpm.ai/s/demo/p2.html' }, { origin: 'null', source: childSrc });
    depth0.sendMessage({ type: 'LINGO_PROTO_NAVIGATE', slug: 'demo', v: 'wrong-v', url: 'https://lingo.newpm.ai/s/demo/p2.html' }, { origin: 'null', source: childSrc });
    await sleep(15);
    assert.strictEqual(depth0.assignCalls.length, assignsBefore, 'out-of-scope or invalid LINGO_PROTO_NAVIGATE must be dropped');

    // Ctrl+J in depth2 relays LINGO_OPEN_REVIEW depth2 -> depth1 -> depth0 -> workspace
    const wsBefore = workspace.messages.length;
    depth2.keydown({ key: 'j', ctrlKey: true });
    await waitFor(() => workspace.messages.slice(wsBefore).some(m => m.data?.type === 'LINGO_OPEN_REVIEW'), 1000, 'opaque Ctrl+J relay');
    const openReview = workspace.messages.slice(wsBefore).find(m => m.data?.type === 'LINGO_OPEN_REVIEW');
    assert.strictEqual(openReview!.targetOrigin, 'https://workspace.example');

    // LINGO_PROTO_RELAY from authorized direct child: clamps LINGO_PAGE_LOADED, strips unused pin payload, drops non-allowlisted types
    const wsBeforeRelay = workspace.messages.length;
    depth0.sendMessage({
      type: 'LINGO_PROTO_RELAY',
      slug: 'demo',
      v: OVERLAY_PROTOCOL_VERSION,
      payload: {
        type: 'LINGO_PAGE_LOADED',
        pagePath: 'a'.repeat(700),
        routeKey: 'b'.repeat(1500),
        title: 'c'.repeat(300),
        extra: 'stripped'
      }
    }, { origin: 'null', source: childSrc });
    depth0.sendMessage({
      type: 'LINGO_PROTO_RELAY',
      slug: 'demo',
      v: OVERLAY_PROTOCOL_VERSION,
      payload: { type: 'LINGO_PIN_CREATED', pinId: 'p1', pin: { arbitrary: 'dropped' } }
    }, { origin: 'null', source: childSrc });
    depth0.sendMessage({
      type: 'LINGO_PROTO_RELAY',
      slug: 'demo',
      v: OVERLAY_PROTOCOL_VERSION,
      payload: { type: 'LINGO_UNTRUSTED_TYPE', foo: 'bar' }
    }, { origin: 'null', source: childSrc });
    await waitFor(() => workspace.messages.length >= wsBeforeRelay + 2, 1000, 'relay sanitization');
    const relayedMsgs = workspace.messages.slice(wsBeforeRelay);
    assert.strictEqual(relayedMsgs.length, 2, 'only allowlisted relay payloads should reach workspace');
    assert.strictEqual(relayedMsgs[0].data.type, 'LINGO_PAGE_LOADED');
    assert.strictEqual(relayedMsgs[0].data.pagePath.length, 512);
    assert.strictEqual(relayedMsgs[0].data.routeKey.length, 1024);
    assert.strictEqual(relayedMsgs[0].data.title.length, 200);
    assert.strictEqual('extra' in relayedMsgs[0].data, false);
    assert.deepStrictEqual({ ...relayedMsgs[1].data }, { type: 'LINGO_PIN_CREATED' });
  } finally {
    depth0.dispose();
    depth1.dispose();
    depth2.dispose();
  }
  console.log('  ✓ 5. Opaque-origin 3-level nesting: HELLO/ACK teardown, 3-hop NAVIGATE, sender auth, out-of-scope rejection, RELAY sanitization');
}

async function main() {
  console.log('Running overlay sandbox & multi-level nesting tests...');
  testSourceContract();
  testStandaloneRootInterception();
  testWorkspaceEmbedPreservesQueryAndNeverNavigatesTop();
  testMultiLevelSameOriginNesting(true);
  testMultiLevelSameOriginNesting(false);
  await testMultiLevelOpaqueOriginNesting();
  await testDeferredParentStartupRace();
  console.log('✅ All overlay sandbox & dedup tests passed!');
}

main().catch(err => {
  console.error('❌ Overlay sandbox test failed:', err);
  process.exit(1);
});
