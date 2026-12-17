import { describe, it, expect } from 'vitest';
import { TriggerDetector } from '../src/input-engine';
import { Combo } from '../src/types';

type Edge = 'press' | 'release';

function detectorFor(trigger: Combo) {
  const edges: Edge[] = [];
  const d = new TriggerDetector(trigger);
  d.onPress(() => edges.push('press'));
  d.onRelease(() => edges.push('release'));
  return { d, edges };
}

describe('TriggerDetector — modifier-only trigger', () => {
  const trigger: Combo = { mods: ['ctrl', 'alt'], key: '' };

  it('latches once on the full modifier set and releases when one lifts', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.modDown('alt');   // full set -> press
    d.modUp('ctrl');    // broken    -> release
    d.modUp('alt');
    expect(edges).toEqual(['press', 'release']);
  });

  it('REPRO: feeding the synthesized cmd back in flaps the latch (the bug)', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.modDown('alt');   // press
    // Simulate the global hook re-observing Hush's own ⌃⌥⌘ injection:
    d.modDown('cmd');   // set is now {ctrl,alt,cmd} != {ctrl,alt} -> release
    d.modUp('cmd');     // back to {ctrl,alt}                      -> press
    d.modDown('cmd');   // -> release
    d.modUp('cmd');     // -> press
    // Without filtering, every injection toggles -> coupe / pas coupe / coupe...
    expect(edges).toEqual(['press', 'release', 'press', 'release', 'press']);
  });

  it('FIX: dropping the synthetic events (as the adapter does) keeps it stable', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.modDown('alt');   // press
    // The adapter calls guard.isSynthetic() and returns early, so the cmd
    // up/down bursts never reach the detector at all -> no toggling.
    d.modUp('alt');     // user lifts a key -> release
    expect(edges).toEqual(['press', 'release']);
  });
});

describe('TriggerDetector — key trigger', () => {
  const trigger: Combo = { mods: ['ctrl', 'alt', 'cmd'], key: 'D' };

  it('fires on the key with the exact modifiers held, ignores auto-repeat', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.modDown('alt');
    d.modDown('cmd');
    d.keyDown('D'); // press
    d.keyDown('D'); // OS auto-repeat -> ignored
    d.keyUp('D');   // release
    expect(edges).toEqual(['press', 'release']);
  });

  it('does not fire without the full modifier set', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.keyDown('D'); // missing alt+cmd -> nothing
    expect(edges).toEqual([]);
  });

  it('is unaffected by other keys (e.g. the held Wispr digit)', () => {
    const { d, edges } = detectorFor(trigger);
    d.modDown('ctrl');
    d.modDown('alt');
    d.modDown('cmd');
    d.keyDown('D'); // press
    d.keyDown('2'); // unrelated key -> ignored
    d.keyUp('2');
    d.keyUp('D');   // release
    expect(edges).toEqual(['press', 'release']);
  });
});

describe('TriggerDetector — lost key-up (stuck modifier)', () => {
  const trigger: Combo = { mods: ['ctrl', 'cmd'], key: '' };

  // `held` is what the OS reports; `t` is the clock.
  function withProbe(trig: Combo = trigger, probeKnows = true) {
    const edges: Edge[] = [];
    const held = new Set<string>();
    let t = 0;
    const d = new TriggerDetector(
      trig,
      probeKnows ? (m) => held.has(m) : () => undefined,
      () => t,
      1000,
    );
    d.onPress(() => edges.push('press'));
    d.onRelease(() => edges.push('release'));
    return { d, edges, held, advance: (ms: number) => { t += ms; } };
  }

  it('REPRO: without a probe, a lost Win key-up makes a lone Ctrl fire the shortcut', () => {
    const { d, edges, advance } = withProbe(trigger, false);
    d.modDown('cmd');           // Win goes down...
    advance(60_000);            // ...its key-up is never seen
    d.modDown('ctrl');          // a plain Ctrl (or Ctrl+Tab from a mouse button)
    expect(edges).toEqual(['press']); // the bug
  });

  it('FIX: a long-held modifier the OS says is up is dropped, so Ctrl alone does nothing', () => {
    const { d, edges, advance } = withProbe();
    d.modDown('cmd');           // OS state: Win is NOT held (key-up lost)
    advance(60_000);
    d.modDown('ctrl');
    d.modUp('ctrl');
    expect(edges).toEqual([]);
  });

  it('FIX: the real shortcut still works afterwards', () => {
    const { d, edges, held, advance } = withProbe();
    d.modDown('cmd');
    advance(60_000);
    d.modDown('ctrl');          // dropped the stuck Win, nothing fires
    d.modUp('ctrl');
    held.add('cmd'); d.modDown('cmd');
    advance(300);
    held.add('ctrl'); d.modDown('ctrl');  // real Ctrl+Win
    expect(edges).toEqual(['press']);
    held.delete('ctrl'); d.modUp('ctrl');
    expect(edges).toEqual(['press', 'release']);
  });

  it('keeps a modifier the OS confirms is held (a genuine long hold)', () => {
    const { d, edges, held, advance } = withProbe();
    held.add('cmd'); d.modDown('cmd');
    advance(60_000);
    held.add('ctrl'); d.modDown('ctrl');
    expect(edges).toEqual(['press']);
  });

  it('does not second-guess a fresh modifier: events reach us late, a quick tap is real', () => {
    const { d, edges, advance } = withProbe();
    d.modDown('cmd');           // tapped: by the time we see it the OS already says "up"
    advance(40);
    d.modDown('ctrl');          // still inside the stale window -> trusted
    expect(edges).toEqual(['press']);
  });

  it('works for key shortcuts too', () => {
    const { d, edges, held, advance } = withProbe({ mods: ['ctrl'], key: 'D' });
    d.modDown('ctrl');          // Ctrl key-up lost, OS says it is up
    advance(60_000);
    d.keyDown('D');             // a bare D must not look like Ctrl+D
    expect(edges).toEqual([]);
    held.add('ctrl'); d.modDown('ctrl');
    d.keyDown('D');
    expect(edges).toEqual(['press']);
  });

  it('does not reset the hold timer on OS auto-repeat of a modifier', () => {
    const { d, edges, advance } = withProbe();
    d.modDown('cmd');
    advance(900);
    d.modDown('cmd');           // auto-repeat
    advance(200);               // 1100 ms since the first down
    d.modDown('ctrl');
    expect(edges).toEqual([]);
  });
});
