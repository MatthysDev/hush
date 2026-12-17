import { uIOhook, UiohookKey } from 'uiohook-napi';
import { Combo, InputEngine, Mod } from './types';
import { normalizeMods } from './combo';
import { dbg } from './debug';

interface UiohookEvent {
  keycode: number;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

const table = UiohookKey as Record<string, number>;

function keyToUiohook(key: string): number {
  const k = key.toUpperCase();
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(k) && table[k] !== undefined) return table[k];
  if (/^[A-Z]$/.test(k) && table[k] !== undefined) return table[k];
  if (/^[0-9]$/.test(k) && table[k] !== undefined) return table[k];
  throw new Error(`Unsupported trigger key: ${key}`);
}

// modifier keycode -> Mod
const MODIFIER_MAP: Record<number, Mod> = {};
function regMod(name: string, mod: Mod) {
  const c = table[name];
  if (typeof c === 'number') MODIFIER_MAP[c] = mod;
}
regMod('Ctrl', 'ctrl'); regMod('CtrlRight', 'ctrl');
regMod('Alt', 'alt'); regMod('AltRight', 'alt');
regMod('Meta', 'cmd'); regMod('MetaRight', 'cmd');
regMod('Shift', 'shift'); regMod('ShiftRight', 'shift');

export function uiohookModifierOf(keycode: number): Mod | null {
  return MODIFIER_MAP[keycode] ?? null;
}
export function isUiohookModifier(keycode: number): boolean {
  return keycode in MODIFIER_MAP;
}
export function isUiohookEscape(keycode: number): boolean {
  return keycode === table.Escape;
}

// Reverse map a raw uiohook keycode to our supported key string (A-Z, 0-9, F1-F24), or null.
export function uiohookKeyToKey(keycode: number): string | null {
  for (const name of Object.keys(table)) {
    if (table[name] !== keycode) continue;
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(name)) return name;
    if (/^[A-Z]$/.test(name)) return name;
    if (/^[0-9]$/.test(name)) return name;
  }
  return null;
}

function sameMods(required: Mod[], pressed: Set<Mod>): boolean {
  if (required.length !== pressed.size) return false;
  return required.every((m) => pressed.has(m));
}

// Pure latch: maps abstract key/modifier events to press/release callbacks.
// No native dependency, so it is unit-testable in isolation. The adapter below
// translates raw uiohook keycodes into these calls.
export class TriggerDetector {
  private pressed = new Set<Mod>(); // currently-held modifiers (live, physical)
  private keyLatched = false;       // key-mode latch
  private modActive = false;        // modifier-only latch
  private pressCb: () => void = () => {};
  private releaseCb: () => void = () => {};
  private lockCb: () => void = () => {};

  private readonly reqMods: Mod[];
  private readonly modOnly: boolean;
  private readonly key: string; // uppercased; '' when modifier-only

  constructor(trigger: Combo) {
    this.reqMods = normalizeMods(trigger.mods);
    this.modOnly = !trigger.key;
    this.key = trigger.key ? trigger.key.toUpperCase() : '';
  }

  onPress(cb: () => void): void { this.pressCb = cb; }
  onRelease(cb: () => void): void { this.releaseCb = cb; }
  onLock(cb: () => void): void { this.lockCb = cb; }

  // Space went down. Only counts on top of a held modifier-only shortcut, which is
  // how Wispr Flow's hands-free chord is built (e.g. Ctrl+Win+Space on Windows).
  spaceDown(): void {
    if (!this.modOnly || !this.modActive) return;
    dbg('detector: space on top of the shortcut', [...this.pressed]);
    this.lockCb();
  }

  modDown(mod: Mod): void {
    this.pressed.add(mod);
    if (this.modOnly) this.evalModOnly();
  }

  modUp(mod: Mod): void {
    this.pressed.delete(mod);
    if (this.modOnly) this.evalModOnly();
  }

  keyDown(key: string): void {
    if (this.modOnly) return;
    if (key.toUpperCase() !== this.key) return;
    if (!sameMods(this.reqMods, this.pressed)) return;
    if (this.keyLatched) return; // ignore OS auto-repeat
    this.keyLatched = true;
    dbg('detector: press (key)', this.key);
    this.pressCb();
  }

  keyUp(key: string): void {
    if (this.modOnly) return;
    if (key.toUpperCase() !== this.key) return;
    if (!this.keyLatched) return;
    this.keyLatched = false;
    dbg('detector: release (key)', this.key);
    this.releaseCb();
  }

  reset(): void {
    this.pressed.clear();
    this.keyLatched = false;
    this.modActive = false;
  }

  private evalModOnly(): void {
    const active = this.reqMods.length > 0 && sameMods(this.reqMods, this.pressed);
    if (active && !this.modActive) {
      this.modActive = true;
      dbg('detector: press (mod-only)', [...this.pressed]);
      this.pressCb();
    } else if (!active && this.modActive) {
      this.modActive = false;
      dbg('detector: release (mod-only)', [...this.pressed]);
      this.releaseCb();
    }
  }
}

export class UiohookInputEngine implements InputEngine {
  private started = false;
  private readonly detector: TriggerDetector;

  private readonly onKeyDown: (e: UiohookEvent) => void;
  private readonly onKeyUp: (e: UiohookEvent) => void;

  constructor(shortcut: Combo) {
    if (shortcut.key) keyToUiohook(shortcut.key); // validate eagerly (throws on unsupported)
    this.detector = new TriggerDetector(shortcut);

    this.onKeyDown = (e) => {
      const mod = MODIFIER_MAP[e.keycode];
      if (mod) { this.detector.modDown(mod); return; }
      // Wispr's hands-free chord (shortcut+Space) is a Windows convention; on macOS
      // it is Fn+Space, which this engine does not see.
      if (e.keycode === table.Space && process.platform === 'win32') { this.detector.spaceDown(); return; }
      const key = uiohookKeyToKey(e.keycode);
      if (key) this.detector.keyDown(key);
    };

    this.onKeyUp = (e) => {
      const mod = MODIFIER_MAP[e.keycode];
      if (mod) { this.detector.modUp(mod); return; }
      const key = uiohookKeyToKey(e.keycode);
      if (key) this.detector.keyUp(key);
    };
  }

  onPress(cb: () => void): void { this.detector.onPress(cb); }
  onRelease(cb: () => void): void { this.detector.onRelease(cb); }
  onLock(cb: () => void): void { this.detector.onLock(cb); }

  start(): void {
    if (this.started) return;
    uIOhook.on('keydown', this.onKeyDown);
    uIOhook.on('keyup', this.onKeyUp);
    uIOhook.start();
    this.started = true;
  }

  stop(): void {
    if (!this.started) return;
    uIOhook.off('keydown', this.onKeyDown);
    uIOhook.off('keyup', this.onKeyUp);
    try { uIOhook.stop(); } catch { /* already stopped */ }
    this.started = false;
    this.detector.reset();
  }
}
