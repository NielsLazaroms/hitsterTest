import { afterEach, describe, expect, it, vi } from 'vitest';
import { Buzzer } from './haptics';

describe('Buzzer', () => {
  function watch(): number[][] {
    const calls: number[][] = [];
    vi.stubGlobal('navigator', {
      vibrate: (pattern: number | number[]) => {
        calls.push(Array.isArray(pattern) ? pattern : [pattern]);
        return true;
      },
    });
    return calls;
  }

  afterEach(() => vi.unstubAllGlobals());

  it('gives a card one pulse, long enough for the motor to arrive', () => {
    const calls = watch();
    new Buzzer().accepted();
    expect(calls).toEqual([[85]]);
  });

  it('answers a code that is not a card with a different pattern', () => {
    const calls = watch();
    new Buzzer().refused('WIFI:S:HomeNet;;');
    expect(calls).toEqual([[45, 90, 45]]);
  });

  /**
   * The point of the class. A code sits in frame for many frames and is
   * reported on each one, so buzzing per report would be a rattle rather than
   * a signal.
   */
  it('refuses the same code once, however many frames see it', () => {
    const calls = watch();
    const buzzer = new Buzzer();
    for (let frame = 0; frame < 60; frame++) buzzer.refused('https://example.com');
    expect(calls).toHaveLength(1);
  });

  it('buzzes again when a different code comes along', () => {
    const calls = watch();
    const buzzer = new Buzzer();
    buzzer.refused('https://example.com');
    buzzer.refused('WIFI:S:HomeNet;;');
    expect(calls).toHaveLength(2);
  });

  it('starts over after a card, so the same bad code buzzes again later', () => {
    const calls = watch();
    const buzzer = new Buzzer();
    buzzer.refused('https://example.com');
    buzzer.accepted();
    buzzer.refused('https://example.com');
    expect(calls).toHaveLength(3);
  });

  it('says nothing on a phone that cannot vibrate', () => {
    vi.stubGlobal('navigator', {});
    const buzzer = new Buzzer();
    expect(() => {
      buzzer.accepted();
      buzzer.refused('nope');
    }).not.toThrow();
  });

  it('survives a browser that throws instead of refusing', () => {
    vi.stubGlobal('navigator', {
      vibrate: () => {
        throw new Error('not allowed');
      },
    });
    expect(() => new Buzzer().accepted()).not.toThrow();
  });
});
