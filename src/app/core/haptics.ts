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
 */

/** Recognised a card: one short tick. */
const ACCEPTED = 25;

/** Read something that is not a card: two shorter ticks, which feels like a
    refusal rather than a confirmation. */
const REFUSED = [12, 60, 12];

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
