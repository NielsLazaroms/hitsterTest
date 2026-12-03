import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Card } from './models';
import { Player, STEP_LENGTHS, stopDelayMs } from './player';
import { SpotifyApi } from './spotify-api';
import { SpotifySdk } from './spotify-sdk';

/**
 * The stop timer is armed more than once per round: when the clock starts,
 * again when the track length arrives, and again on any clip-length change.
 * The first two land within milliseconds of each other on a Hitsnip round, so
 * the arithmetic has to give the same deadline every time it is asked.
 */
describe('stopDelayMs', () => {
  const ROUND_ONE = STEP_LENGTHS[0]; // 0.5 s

  it('waits out the rest of the round when playback has just been confirmed', () => {
    // Confirmed 50 ms into the song, so 450 ms of a 500 ms round is left.
    expect(stopDelayMs(ROUND_ONE, 50, 0, 0)).toBe(450);
  });

  it('does not restart the round when it is armed again a moment later', () => {
    // The regression: the track-length lookup re-arms ~70 ms in. Measured from
    // a whole-second clock that read as "0 s elapsed", so the round was handed
    // its full length a second time — 450 ms here instead of 380.
    expect(stopDelayMs(ROUND_ONE, 50, 70, 0)).toBe(380);
  });

  it('lands on the same deadline however often it is armed', () => {
    // 20 ms into the song, re-armed at 10 ms intervals: each answer plus the
    // time already gone must still point at the same instant.
    const deadlines = [0, 10, 20, 30, 40].map(
      (since) => since + stopDelayMs(ROUND_ONE, 20, since, 0),
    );
    expect(new Set(deadlines)).toEqual(new Set([480]));
  });

  it('counts a resume from where the song is, not from zero', () => {
    // Resumed 10 s into a 30 s clip: 20 s left, not another 30.
    expect(stopDelayMs(30, 10_000, 0, 0)).toBe(20_000);
  });

  it('sends the stop at once when the round is already over', () => {
    // Connect latency routinely exceeded a short round; clamping is what kept
    // the deck moving rather than scheduling a pause in the past.
    expect(stopDelayMs(ROUND_ONE, 800, 0, 0)).toBe(0);
  });

  it('sends the pause one leg early to allow for the trip', () => {
    expect(stopDelayMs(ROUND_ONE, 0, 0, 40)).toBe(460);
  });

  it('gives every rung of the ladder its own length from the top', () => {
    const lengths = STEP_LENGTHS.map((step) => stopDelayMs(step, 0, 0, 0));
    expect(lengths).toEqual([500, 1000, 2000, 4000, 8000, 16_000, 30_000, 60_000]);
  });

  it('keeps the ladder climbing, so no two rounds are the same length', () => {
    const climbing = STEP_LENGTHS.every(
      (step, index) => index === 0 || step > STEP_LENGTHS[index - 1],
    );
    expect(climbing).toBe(true);
  });
});

/**
 * The scan screen drops the finished card by firing its pause off unawaited, so
 * that pause can still be on its way when the next card is scanned. Spotify
 * applies commands in the order they reach it, so it used to land after the new
 * play and silence the song that had just started.
 */
describe('Player, a pause already sent against a new play', () => {
  const CARD: Card = {
    id: '4iV5W9uYEdYUVa79Axb7Rh',
    uri: 'spotify:track:4iV5W9uYEdYUVa79Axb7Rh',
    title: '',
    artist: '',
    year: 0,
  };

  /**
   * A player wired to a fake transport whose pause only completes when the test
   * says so, which is what makes the ordering observable at all: in the real
   * thing the window is however long Spotify takes to answer.
   */
  function setUp() {
    const order: string[] = [];
    const held: (() => void)[] = [];

    const api = {
      pause: () => {
        order.push('pause sent');
        return new Promise<void>((resolve) => held.push(resolve));
      },
      play: () => {
        order.push('play');
        return Promise.resolve();
      },
      resume: () => {
        order.push('resume');
        return Promise.resolve();
      },
      // Classic mode checks a second and a half later that the device really
      // plays. That check is fired off unawaited and outlives these tests, so
      // it must find something to call rather than throw into the void.
      playbackState: () => Promise.resolve({ playing: true, progressMs: 500 }),
    };

    // Unused: a saved Connect device keeps playback off the in-app player, and
    // these stubs are here so an unexpected call shows up as one.
    const sdk = {
      pause: vi.fn(),
      resume: vi.fn(),
      seek: vi.fn(),
      state: vi.fn(),
      waitForDevice: vi.fn(),
      activate: vi.fn(),
      load: vi.fn(),
      error: () => '',
    };

    // The player reads its saved device and mode on construction.
    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        { provide: SpotifyApi, useValue: api as unknown as SpotifyApi },
        { provide: SpotifySdk, useValue: sdk as unknown as SpotifySdk },
      ],
    });

    const player = TestBed.inject(Player);
    player.setDevice('speaker-1');

    return { player, order, land: () => held.splice(0).forEach((resolve) => resolve()) };
  }

  it('holds the play until the pause has landed', async () => {
    const { player, order, land } = setUp();

    // What "next card" does: the camera opens first, then the old card goes.
    void player.clear();
    expect(order).toEqual(['pause sent']);

    // The scan hits while that pause is still in flight.
    const started = player.start(CARD);
    await Promise.resolve();
    expect(order).toEqual(['pause sent']);

    land();
    await started;
    expect(order).toEqual(['pause sent', 'play']);

    void player.clear();
    land();
  });

  it('drops a play whose card was cleared while it waited', async () => {
    const { player, order, land } = setUp();

    void player.clear();
    const started = player.start(CARD);
    // Backing out before the pause lands: this play is no longer the one wanted.
    void player.clear();

    land();
    await started;

    expect(order).not.toContain('play');
    expect(player.status()).toBe('idle');
    expect(player.card()).toBeNull();
  });

  /**
   * The wait has to be bounded. A pause is a fetch with no timeout, so one lost
   * to a network change never settles, and a play that waited on it forever
   * would leave the deck silent with nothing on screen to explain it.
   */
  it('gives up on a pause that never lands rather than hanging the deck', async () => {
    const { player, order } = setUp();

    vi.useFakeTimers();
    try {
      // No land() anywhere in this test: this pause is simply lost.
      void player.clear();
      void player.start(CARD);
      await vi.advanceTimersByTimeAsync(2000);

      expect(order).toEqual(['pause sent', 'play']);
    } finally {
      void player.clear();
      vi.useRealTimers();
    }
  });

  /**
   * And once it has been given up for lost it must be forgotten, or every card
   * after it would pay the same wait again for an answer that never comes.
   */
  it('stops waiting on a pause it has already given up for lost', async () => {
    const { player, order } = setUp();

    vi.useFakeTimers();
    try {
      // Again no land(): the first card's pause is lost for good.
      void player.clear();
      void player.start(CARD);
      await vi.advanceTimersByTimeAsync(2000);
      order.length = 0;

      // The next card starts at once: there is nothing really in flight.
      void player.start(CARD);
      await vi.advanceTimersByTimeAsync(1);
      expect(order).toEqual(['play']);
    } finally {
      void player.clear();
      vi.useRealTimers();
    }
  });

  /**
   * The same race from the other side: the stop timer fires its own pause off
   * unawaited, so a resume can be waiting on it when the player moves on to the
   * next card. The resume must then be dropped, or a song plays with no card on
   * the screen.
   */
  it('drops a resume whose card was cleared while it waited', async () => {
    const { player, order, land } = setUp();

    const started = player.start(CARD);
    land();
    await started;
    order.length = 0;

    // The clip ends, which pauses without waiting for the answer.
    void player.pause('clip');
    // Resume, then move on to the next card before that pause has landed.
    const resumed = player.resume();
    void player.clear();

    land();
    await resumed;

    expect(order).not.toContain('resume');
    expect(player.card()).toBeNull();
  });
});
