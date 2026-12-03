/**
 * A short buzz, where the phone has one.
 *
 * The scan screen is the one place in this app that genuinely needs it: the
 * player is looking at the card, not at the phone, and the screen is blank on
 * purpose — so a buzz is the only way to say "got it" without saying what it
 * got.
 *
 * Android Chromium honours this. iOS does not implement the Vibration API at
 * all, in any browser, since they are all WebKit, and the one workaround going
 * around (clicking the label of a hidden `<input type="checkbox" switch>`)
 * wants a real tap behind it — which a code recognised in a camera frame has
 * not got. So this is an enhancement for the Android phones at the table, and
 * silently nothing on an iPhone. Nothing is built on top of it.
 *
 * Two things about it cannot be fixed from here, and both were met on a real
 * phone:
 *
 *  - **How hard it buzzes is not ours to set.** The API takes durations and
 *    nothing else; amplitude, frequency and waveform are explicitly out of
 *    scope of the spec. The only lever is a longer pulse, and that matters
 *    more than it sounds: a vibration motor needs time to spin up, so
 *    anything under ~30 ms is spent getting going and is barely felt. Hence
 *    the lengths below, which are long enough to arrive rather than merely
 *    be sent.
 *  - **Whether it buzzes at all is the phone's call.** Some Android builds
 *    suppress app vibration outside vibrate mode, and silent and
 *    do-not-disturb modes are honoured by design, so that a page cannot
 *    announce itself on a phone its owner has quieted. A system haptic
 *    intensity setting caps it further. None of that is overridable, and
 *    trying would be the wrong thing to want.
 */

/** Recognised a card: one solid pulse. Long enough that the motor is at
    speed for most of it, which is what makes it felt rather than guessed
    at — 25 ms, where this started, read as almost nothing on a phone. */
const ACCEPTED = 60;

/** Read something that is not a card: two pulses with a clear gap, so it is
    told apart from the single pulse of a card by rhythm rather than by
    strength, which is not ours to vary. */
const REFUSED = [35, 90, 35];

function buzz(pattern: number | number[]): void {
  try {
    // Absent on iOS and on desktops; a no-op there rather than a failure.
    navigator.vibrate?.(pattern);
  } catch {
    /* some browsers throw instead of refusing, which is just as fine */
  }
}

/**
 * Keeps the buzzing sane while the camera runs.
 *
 * A code stays in frame for many frames, and the scanner reports it on each
 * one. Setting a message again costs nothing, but buzzing again every ~16 ms
 * would be a continuous rattle, so a refusal buzzes once per code and only
 * buzzes again when a *different* code comes along.
 */
export class Buzzer {
  private lastRefused = '';

  /** A card was read. Buzzes once; the next refusal is new again. */
  accepted(): void {
    this.lastRefused = '';
    buzz(ACCEPTED);
  }

  /** A code that is not a card was read. Buzzes only for a code it did not
      just refuse. */
  refused(value: string): void {
    if (value === this.lastRefused) return;
    this.lastRefused = value;
    buzz(REFUSED);
  }

  /** A fresh scan: whatever was refused before is no longer current. */
  reset(): void {
    this.lastRefused = '';
  }
}
