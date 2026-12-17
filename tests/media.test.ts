import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import type { ChildProcess } from 'child_process';
import { WindowsMediaController, createMediaController, SpawnFn } from '../src/media';

class FakeStdin extends EventEmitter {
  writable = true;
  writes: string[] = [];
  ended = false;
  write(chunk: string) { this.writes.push(chunk); return true; }
  end() { this.writable = false; this.ended = true; }
}

class FakeChild extends EventEmitter {
  stdin = new FakeStdin();
  stdout = new EventEmitter();
}

function rig() {
  const children: FakeChild[] = [];
  const spawned: { command: string; args: string[]; options: unknown }[] = [];
  const spawn: SpawnFn = (command, args, options) => {
    spawned.push({ command, args, options });
    const child = new FakeChild();
    children.push(child);
    return child as unknown as ChildProcess;
  };
  const media = new WindowsMediaController('C:\\app\\media-control.ps1', spawn, 'powershell.exe');
  return { media, children, spawned };
}

describe('WindowsMediaController', () => {
  it('runs the helper script hidden, for that script only', () => {
    const { media, spawned } = rig();
    media.start();
    expect(spawned).toHaveLength(1);
    expect(spawned[0].command).toBe('powershell.exe');
    expect(spawned[0].args).toEqual([
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\app\\media-control.ps1',
    ]);
    expect(spawned[0].options).toMatchObject({ windowsHide: true });
  });

  it('sends pause and resume as lines on stdin', () => {
    const { media, children } = rig();
    media.pause();
    media.resume();
    expect(children[0].stdin.writes).toEqual(['pause\n', 'resume\n']);
  });

  it('starts lazily and keeps a single helper', () => {
    const { media, spawned } = rig();
    expect(spawned).toHaveLength(0);
    media.start();
    media.pause();
    media.resume();
    media.start();
    expect(spawned).toHaveLength(1);
  });

  it('restarts the helper if it died', () => {
    const { media, children, spawned } = rig();
    media.pause();
    children[0].emit('exit', 1);
    media.resume();
    expect(spawned).toHaveLength(2);
    expect(children[1].stdin.writes).toEqual(['resume\n']);
  });

  it('stop closes stdin so the helper resumes what it holds, then a later call restarts it', () => {
    const { media, children, spawned } = rig();
    media.pause();
    media.stop();
    expect(children[0].stdin.ended).toBe(true);
    media.pause();
    expect(spawned).toHaveLength(2);
  });

  it('never throws when the helper cannot be started', () => {
    const media = new WindowsMediaController('x.ps1', () => { throw new Error('ENOENT'); }, 'powershell.exe');
    expect(() => { media.start(); media.pause(); media.resume(); media.stop(); }).not.toThrow();
  });

  it('never throws when the helper is already gone', () => {
    const { media, children } = rig();
    media.pause();
    children[0].stdin.write = () => { throw new Error('EPIPE'); };
    expect(() => media.resume()).not.toThrow();
  });
});

describe('createMediaController', () => {
  it('only exists on Windows', () => {
    expect(createMediaController('win32', 'x.ps1')).toBeInstanceOf(WindowsMediaController);
    expect(createMediaController('darwin', 'x.ps1')).toBeNull();
    expect(createMediaController('linux', 'x.ps1')).toBeNull();
  });
});
