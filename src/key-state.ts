import { Mod } from './types';
import { dbg } from './debug';

// Asks the OS whether a modifier is *really* held right now. The global hook only
// reports transitions, so a lost key-up (Win+L, Win+D, a UAC prompt, another hook
// swallowing the event...) would otherwise leave Hush believing that key is still
// down forever. Returns undefined for "can't tell" — the caller then trusts its own
// bookkeeping, exactly as before.
export type KeyStateProbe = (mod: Mod) => boolean | undefined;

// Windows virtual-key codes. GetAsyncKeyState treats the generic codes as "either side".
const VK: Record<Mod, number[]> = {
  ctrl: [0x11],
  alt: [0x12],
  shift: [0x10],
  cmd: [0x5b, 0x5c], // left / right Windows key
};

export function createKeyStateProbe(platform: string): KeyStateProbe | undefined {
  if (platform !== 'win32') return undefined;
  try {
    // koffi is a prebuilt N-API FFI — no compilation, ABI-stable under Electron.
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const getAsyncKeyState: (vk: number) => number = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)');
    return (mod) => {
      try {
        return VK[mod].some((vk) => (getAsyncKeyState(vk) & 0x8000) !== 0);
      } catch {
        return undefined;
      }
    };
  } catch (err) {
    dbg('key-state: probe unavailable', err instanceof Error ? err.message : String(err));
    return undefined;
  }
}
