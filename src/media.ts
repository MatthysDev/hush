import { spawn as nodeSpawn, ChildProcess, SpawnOptions } from 'child_process';
import * as path from 'path';
import { MediaController } from './types';
import { dbg } from './debug';

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const defaultSpawn: SpawnFn = (command, args, options) => nodeSpawn(command, args, options);

function defaultPowershell(): string {
  const root = process.env.SystemRoot || 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

// Pauses the media players Windows knows about (Spotify, a browser tab playing a
// video, ...) while Hush has Discord muted, and resumes only the ones it paused.
//
// The work happens in scripts/media-control.ps1, kept running so each command is
// instant: it talks to the Windows media sessions, the same list the keyboard
// Play/Pause key drives. We speak a two-word protocol on its stdin ("pause" /
// "resume"). When Hush quits or crashes its stdin closes and the script resumes
// whatever it still holds, so music is never left paused.
//
// Everything here is best effort: a failure must never get in the way of the
// Discord mute itself.
export class WindowsMediaController implements MediaController {
  private child: ChildProcess | null = null;

  constructor(
    private readonly scriptPath: string,
    private readonly spawn: SpawnFn = defaultSpawn,
    private readonly powershell: string = defaultPowershell(),
  ) {}

  // Starts the helper if it isn't running. Called ahead of time so the first
  // dictation doesn't pay PowerShell's startup cost.
  start(): void {
    if (this.child) return;
    try {
      // Bypass applies to this one script only; it is not a change to the system policy.
      const proc = this.spawn(
        this.powershell,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const forget = () => { if (this.child === proc) this.child = null; };
      proc.on('error', (err) => { dbg('media: helper error', err.message); forget(); });
      proc.on('exit', forget);
      proc.stdin?.on('error', () => { /* helper gone: next command restarts it */ });
      proc.stdout?.on('data', (data) => dbg('media:', String(data).trim()));
      this.child = proc;
    } catch (err) {
      dbg('media: could not start helper', err instanceof Error ? err.message : String(err));
    }
  }

  pause(): void { this.send('pause'); }
  resume(): void { this.send('resume'); }

  // Closing stdin makes the helper resume what it holds, then exit.
  stop(): void {
    const proc = this.child;
    this.child = null;
    try { proc?.stdin?.end(); } catch { /* already closed */ }
  }

  private send(command: 'pause' | 'resume'): void {
    try {
      this.start();
      const stdin = this.child?.stdin;
      if (stdin && stdin.writable) stdin.write(command + '\n');
    } catch (err) {
      dbg('media: send failed', err instanceof Error ? err.message : String(err));
    }
  }
}

// Media pausing relies on the Windows media session API: other platforms get null.
export function createMediaController(
  platform: NodeJS.Platform,
  scriptPath: string,
  spawn?: SpawnFn,
): MediaController | null {
  return platform === 'win32' ? new WindowsMediaController(scriptPath, spawn) : null;
}
