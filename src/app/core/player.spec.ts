import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import type { Card } from './models';
import { Player, STEP_LENGTHS, stopDelayMs } from './player';
import { SpotifyApi } from './spotify-api';
import { LOCAL_DEVICE, SpotifySdk, type LocalState } from './spotify-sdk';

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
      // The real SDK reports every change through this, and the player keeps an
      // effect on it; a fake without it throws inside that effect.
      live: signal<LocalState | null>(null),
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

/**
 * The player in this page is also driven from outside it. Android puts a media
 * notification over a tab that is making sound, and its pause button reaches
 * the SDK without passing through this app at all — so the audio stopped while
 * the tape counter kept running, which is what a player sees.
 */
describe('Player, playback changed outside the app', () => {
  const CARD: Card = {
    id: '4iV5W9uYEdYUVa79Axb7Rh',
    uri: 'spotify:track:4iV5W9uYEdYUVa79Axb7Rh',
    title: '',
    artist: '',
    year: 0,
  };

  /** A player on the in-app device, with a card playing and the clock running. */
  async function playing() {
    const live = signal<LocalState | null>(null);
    let position = 0;

    const sdk = {
      live,
      waitForDevice: () => Promise.resolve('in-page-1'),
      // Advancing, ours, and near the top: what confirmLocal waits for before
      // it lets a round begin.
      state: () =>
        Promise.resolve({
          playing: true,
          progressMs: (position += 60),
          loading: false,
          uris: [CARD.uri],
        }),
      pause: () => Promise.resolve(),
      resume: () => Promise.resolve(),
      seek: () => Promise.resolve(),
      activate: () => Promise.resolve(),
      load: () => Promise.resolve(),
      error: () => '',
    };

    localStorage.clear();
    TestBed.configureTestingModule({
      providers: [
        {
          provide: SpotifyApi,
          useValue: { play: () => Promise.resolve() } as unknown as SpotifyApi,
        },
        { provide: SpotifySdk, useValue: sdk as unknown as SpotifySdk },
      ],
    });

    const player = TestBed.inject(Player);
    // The saved device is the in-app player by default, which is the path a
    // media notification can reach.
    expect(player.deviceId()).toBe(LOCAL_DEVICE);

    await player.start(CARD);
    expect(player.status()).toBe('playing');
    return { player, live };
  }

  function report(live: ReturnType<typeof signal<LocalState | null>>, state: LocalState) {
    live.set(state);
    TestBed.flushEffects();
  }

  /**
   * On the real clock, not a faked one: the counter is a live interval started
   * before this test could install fake timers, and the whole question is
   * whether that interval keeps counting. So this one waits out a real second
   * on each side of the pause.
   */
  it('stops the counter when something else pauses the music', async () => {
    const { player, live } = await playing();
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    await wait(1100);
    const reached = player.seconds();
    expect(reached).toBeGreaterThan(0);

    // The notification's pause button.
    report(live, { playing: false, progressMs: reached * 1000, loading: false, uris: [CARD.uri] });
    expect(player.status()).toBe('paused');

    // The regression: the counter used to run on against silence.
    await wait(1100);
    expect(player.seconds()).toBe(reached);
  });

  it('picks the counter up again, from where the player says it is', async () => {
    const { player, live } = await playing();

    report(live, { playing: false, progressMs: 2000, loading: false, uris: [CARD.uri] });
    expect(player.status()).toBe('paused');

    // Play pressed in the notification, twelve seconds into the song.
    report(live, { playing: true, progressMs: 12_000, loading: false, uris: [CARD.uri] });
    expect(player.status()).toBe('playing');
    expect(player.seconds()).toBe(12);
  });

  it('ignores a reading taken while the track is still loading', async () => {
    const { player, live } = await playing();

    // During a load the SDK reports not-paused at a standing position, and a
    // paused reading there says nothing about what the listener did.
    report(live, { playing: false, progressMs: 0, loading: true, uris: [CARD.uri] });
    expect(player.status()).toBe('playing');
  });

  it('leaves a Connect device alone, where these reports are not about us', async () => {
    const { player, live } = await playing();
    player.setDevice('speaker-1');

    report(live, { playing: false, progressMs: 3000, loading: false, uris: [CARD.uri] });
    expect(player.status()).toBe('playing');
  });
});
