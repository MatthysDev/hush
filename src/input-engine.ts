import { uIOhook, UiohookKey } from 'uiohook-napi';
import { Combo, InputEngine, Mod } from './types';
import { normalizeMods } from './combo';
import { dbg } from './debug';
import { createKeyStateProbe, KeyStateProbe } from './key-state';

// How long a modifier must have been "held" before we trust the OS over our own
// bookkeeping when they disagree (see TriggerDetector.dropStuckModifiers).
const STALE_MODIFIER_MS = 1000;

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
  private downSince = new Map<Mod, number>(); // when each held modifier went down
  private pressCb: () => void = () => {};
  private releaseCb: () => void = () => {};

  private readonly reqMods: Mod[];
  private readonly modOnly: boolean;
  private readonly key: string; // uppercased; '' when modifier-only

  constructor(
    trigger: Combo,
    // Optional ground truth from the OS, used to drop a modifier whose key-up we missed.
    private readonly probe?: KeyStateProbe,
    private readonly now: () => number = Date.now,
    private readonly staleMs = STALE_MODIFIER_MS,
  ) {
    this.reqMods = normalizeMods(trigger.mods);
    this.modOnly = !trigger.key;
    this.key = trigger.key ? trigger.key.toUpperCase() : '';
  }

  onPress(cb: () => void): void { this.pressCb = cb; }
  onRelease(cb: () => void): void { this.releaseCb = cb; }

  modDown(mod: Mod): void {
    this.dropStuckModifiers(mod);
    if (!this.pressed.has(mod)) this.downSince.set(mod, this.now()); // not on OS auto-repeat
    this.pressed.add(mod);
    if (this.modOnly) this.evalModOnly();
  }

  modUp(mod: Mod): void {
    this.pressed.delete(mod);
    this.downSince.delete(mod);
    if (this.modOnly) this.evalModOnly();
  }

  // A modifier we think is held but the OS says is up, and that has been "held" for a
  // while, is a lost key-up: forget it. Otherwise one stuck Win key makes a lone Ctrl
  // (or the mouse's Ctrl+Tab "next tab" button) look like the full Ctrl+Win shortcut.
  // Only long-held modifiers are checked: the hook's events reach us slightly after
  // the fact, so a key that was just tapped must not be mistaken for a stuck one.
  private dropStuckModifiers(except?: Mod): void {
    if (!this.probe) return;
    const t = this.now();
    for (const m of [...this.pressed]) {
      if (m === except) continue;
      if (t - (this.downSince.get(m) ?? t) < this.staleMs) continue;
      if (this.probe(m) === false) {
        dbg('detector: dropping stuck modifier', m);
        this.pressed.delete(m);
        this.downSince.delete(m);
      }
    }
  }

  keyDown(key: string): void {
    if (this.modOnly) return;
    if (key.toUpperCase() !== this.key) return;
    this.dropStuckModifiers();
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
    this.downSince.clear();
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
    this.detector = new TriggerDetector(shortcut, createKeyStateProbe(process.platform));

    this.onKeyDown = (e) => {
      const mod = MODIFIER_MAP[e.keycode];
      if (mod) { this.detector.modDown(mod); return; }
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
