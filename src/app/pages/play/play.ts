import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { Icon } from '../../core/icon';
import { Buzzer } from '../../core/haptics';
import { Nav } from '../../core/nav';
import { Player, STEP_LENGTHS } from '../../core/player';
import { SpotifyApi } from '../../core/spotify-api';
import { LOCAL_DEVICE, SpotifySdk } from '../../core/spotify-sdk';
import { isInAppBrowser } from '../../core/environment';
import { QrScanner, trackIdFromScan, explainCameraError } from '../../core/scanner';

type Mode = 'idle' | 'scanning' | 'playing';

@Component({
  selector: 'app-play',
  imports: [RouterLink, FormsModule, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './play.html',
  styleUrl: './play.css',
})
export class Play implements OnDestroy {
  private readonly api = inject(SpotifyApi);
  private readonly sdk = inject(SpotifySdk);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);

  protected readonly player = inject(Player);
  protected readonly nav = inject(Nav);

  private readonly video = viewChild<ElementRef<HTMLVideoElement>>('video');
  private readonly scanner = new QrScanner();
  /** Says "got it" without the screen saying what: the player is looking at
      the card, not the phone. Nothing on an iPhone, which has no vibration
      API — see haptics.ts. */
  private readonly buzzer = new Buzzer();

  readonly mode = signal<Mode>('idle');
  readonly hint = signal('Richt op de code op de voorkant van een kaart.');

  /** A card that arrived by link and is waiting for the tap that lets this
      page make a sound. Null in every other case. */
  readonly waiting = signal<string | null>(null);

  readonly inApp = isInAppBrowser();

  /** Set when the camera read a code that is not a card, and shown over the
      camera itself: the scan goes on, so the idle screen's hint would not be
      read by anyone. Cleared when the next scan starts. */
  readonly refused = signal('');

  /** Fragment length, tunable straight from the deck. Kept short for the bar;
      the long form lives in Settings, both bound to the same player signal. */
  readonly clipOptions = [
    { value: 0, label: 'Onbeperkt' },
    { value: 15, label: '15 s' },
    { value: 30, label: '30 s' },
    { value: 45, label: '45 s' },
  ];

  /** The step ladder, for the rung display on the playing view. */
  readonly steps = STEP_LENGTHS;

  /** How much of the song the current Hitsnip round plays, e.g. "0,5 s". */
  readonly stepLabel = computed(() => `${this.player.stepLength().toLocaleString('nl-NL')} s`);

  /** The bar names the tape that is in the deck. */
  readonly modeName = computed(() => (this.player.gameMode() === 'steps' ? 'Hitsnip' : 'Klassiek'));

  constructor() {
    // The mode is the route: /play/classic or /play/steps. Anything else goes
    // back to the shelf to pick one.
    const mode = this.route.snapshot.paramMap.get('mode');
    if (mode !== 'classic' && mode !== 'steps') {
      void this.router.navigate(['/play'], { replaceUrl: true });
      return;
    }
    this.player.setGameMode(mode);

    // Start the in-app player now, not on the first scan: it takes a moment to
    // register with Spotify, and that wait would otherwise land between the tap
    // and the music. Loading it here rather than at boot keeps the script off
    // the screens that never play anything.
    void this.sdk.load();

    const pending = this.route.snapshot.queryParamMap.get('t');
    if (pending) {
      void this.router.navigate([], { replaceUrl: true, queryParams: {} });
      // A link arrives with no tap behind it, and a mobile browser will not
      // let the page make a sound until it has had one — so the in-app player
      // cannot start here, however the play command is sent. Hold the card and
      // let the player press a key. A Connect device has no such restriction:
      // the sound comes out of the laptop or speaker, not this page, so there
      // the link can still play on arrival as it always did.
      if (this.player.deviceId() === LOCAL_DEVICE) this.waiting.set(pending);
      else void this.launch(pending);
    }
  }

  /**
   * Plays the card a link arrived with. The tap is the point: it is what
   * unblocks audio, so `activate()` goes first and unawaited, exactly as on
   * the scan key.
   */
  async playWaiting(): Promise<void> {
    const id = this.waiting();
    if (!id) return;
    void this.sdk.activate();
    this.waiting.set(null);
    await this.launch(id);
  }

  ngOnDestroy(): void {
    this.scanner.stop();
  }

  // ------------------------------------------------------------ scanning --

  async startScan(): Promise<void> {
    if (this.mode() === 'scanning') return;

    // First thing in the tap, and deliberately not awaited: a mobile browser
    // only unblocks audio for a gesture, the play command arrives much later
    // over the network, and awaiting here would push the camera prompt out of
    // the same gesture.
    void this.sdk.activate();
    this.refused.set('');
    this.buzzer.reset();

    try {
      // Ask for the camera first: the permission prompt then belongs to the
      // tap that opened it, and a refusal never leaves a dead camera screen.
      await this.scanner.acquire();
    } catch (error) {
      // Fall back to the scan screen (never leave the caller's screen, e.g. the
      // playing view when this was reached from "Next card").
      this.mode.set('idle');
      this.hint.set(explainCameraError(error, this.inApp));
      return;
    }

    this.mode.set('scanning');

    const element = await this.videoElement();
    if (!element) {
      this.scanner.stop();
      this.mode.set('idle');
      this.hint.set('De cameraweergave ging niet open. Probeer het opnieuw.');
      return;
    }

    try {
      await this.scanner.attach(element, (value) => this.onScan(value));
    } catch (error) {
      this.scanner.stop();
      this.mode.set('idle');
      this.hint.set(explainCameraError(error, this.inApp));
    }
  }

  /**
   * The <video> only exists once Angular has rendered the scanning branch, and
   * that happens on a later task than the signal write. Awaiting a resolved
   * promise is not enough: it runs before change detection, so the element is
   * still missing and the scan used to abort without saying anything.
   */
  private async videoElement(): Promise<HTMLVideoElement | null> {
    // setTimeout rather than requestAnimationFrame: frames stop being served
    // to a hidden or throttled page, and waiting on one that never arrives
    // hangs the scan with nothing on screen to explain it.
    for (let attempt = 0; attempt < 60; attempt++) {
      const element = this.video()?.nativeElement;
      if (element) return element;
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    return null;
  }

  /**
   * A decoded code. Returns whether it was a card, which is what tells the
   * scanner to stop: a code this app cannot read is answered on the spot
   * instead of being handed to Spotify as a track id, which failed in a
   * language nobody here chose and sometimes blamed the speaker.
   */
  private onScan(value: string): boolean {
    const id = trackIdFromScan(value);
    if (!id) {
      this.refused.set('Dit is geen Mixtape-kaart. Richt op de code op de voorkant.');
      // Once per code, not once per frame: the scanner reports the same one
      // for as long as it stays in view.
      this.buzzer.refused(value);
      return false;
    }

    this.refused.set('');
    this.buzzer.accepted();
    void this.launch(id);
    return true;
  }

  cancelScan(): void {
    this.scanner.stop();
    this.mode.set('idle');
  }

  // ---------------------------------------------------------- playback --

  private async launch(rawId: string): Promise<void> {
    const id = rawId.trim();
    if (!id) return;

    // A scanned card is self-contained: the id is the track. Play it straight
    // away from a URI built from the id — nothing is looked up or stored to
    // start playback.
    this.mode.set('playing');
    await this.player.start({ id, uri: `spotify:track:${id}`, title: '', artist: '', year: 0 });

    if (this.player.error()) {
      this.mode.set('idle');
      this.hint.set(this.player.error());
      return;
    }

    // Look up the track length so the tape counter stops when the song ends.
    try {
      this.player.setDuration(id, await this.api.trackLengthMs(id));
    } catch {
      /* no length — the clock just runs to the clip limit or a manual stop */
    }
  }

  onClipChange(value: string): void {
    this.player.setClipLength(Number(value));
  }

  async togglePause(): Promise<void> {
    if (this.player.status() === 'playing') await this.player.pause();
    else await this.player.resume();
  }

  async nextCard(): Promise<void> {
    this.hint.set('Richt op de code op de voorkant van een kaart.');
    // Open the camera straight away — no extra "Scan a card" tap. Acquire it
    // first so it stays inside this tap gesture, then stop the old song in the
    // background. If the camera can't open, startScan drops to the scan screen.
    await this.startScan();
    void this.player.clear();
  }
}
