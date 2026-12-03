import jsQR from 'jsqr';

interface BarcodeHit {
  rawValue: string;
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<BarcodeHit[]>;
}

type BarcodeDetectorCtor = new (options: { formats: string[] }) => BarcodeDetectorLike;

/**
 * Reads QR codes from the rear camera.
 *
 * Uses the browser's own BarcodeDetector where it exists (Android Chrome) and
 * falls back to decoding canvas frames with jsQR everywhere else (iOS Safari).
 *
 * getUserMedia only works in a secure context, which means https:// or the
 * loopback address: http://127.0.0.1:5200 is fine, a LAN IP is not.
 */
/**
 * Turns a getUserMedia failure into something a player can act on.
 *
 * Every cause below lands in the same catch block and looks identical from the
 * outside, but the fixes are unrelated: one is a browser permission, one means
 * closing another app, and one cannot be fixed on the current page at all.
 */
export function explainCameraError(error: unknown, inApp: boolean): string {
  if (inApp) {
    return (
      'De browser die in een chat-app is ingebouwd, opent de camera niet. Tik op de ⋯- of ' +
      'deelknop, kies "Open in browser" en probeer het opnieuw.'
    );
  }

  if (!window.isSecureContext) {
    return 'De camera heeft een https://-adres nodig. Open de gehoste site in plaats van een lokale.';
  }

  const name = error instanceof DOMException ? error.name : '';

  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return (
        'Toegang tot de camera is geweigerd. Tik op het icoon links in de adresbalk, geef deze ' +
        'site toegang tot de camera en herlaad de pagina.'
      );
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Geen camera gevonden op dit apparaat.';
    case 'NotReadableError':
    case 'AbortError':
      return 'Iets anders gebruikt de camera. Sluit andere camera-apps en probeer het opnieuw.';
    default:
      return 'De camera kon niet worden gestart. Probeer het opnieuw.';
  }
}

export class QrScanner {
  private stream: MediaStream | null = null;
  private frame = 0;
  private detector: BarcodeDetectorLike | null = null;
  private readonly canvas = document.createElement('canvas');

  /**
   * Opens the camera. Kept separate from attaching it so the caller can ask
   * while the user's tap is still the current gesture (browsers are stricter
   * about permission prompts raised later), and so a refusal is known before
   * the camera screen is shown.
   */
  async acquire(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new DOMException('getUserMedia unavailable', 'NotFoundError');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    return this.stream;
  }

  /**
   * Starts decoding frames. `onResult` says whether the code was one of ours:
   * false leaves the camera running, so a poster or a Wi-Fi code in the frame
   * does not end the scan the player asked for.
   */
  async attach(video: HTMLVideoElement, onResult: (value: string) => boolean): Promise<void> {
    if (!this.stream) throw new DOMException('camera not acquired', 'InvalidStateError');

    video.srcObject = this.stream;
    await video.play();

    const Ctor = (globalThis as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    if (Ctor) {
      try {
        this.detector = new Ctor({ formats: ['qr_code'] });
      } catch {
        this.detector = null;
      }
    }

    const context = this.canvas.getContext('2d', { willReadFrequently: true });

    const tick = async (): Promise<void> => {
      if (!this.stream) return;

      const value = this.detector
        ? await this.detectNative(video)
        : this.detectFallback(video, context);

      if (value && onResult(value)) {
        this.stop();
        return;
      }

      this.frame = requestAnimationFrame(() => void tick());
    };

    void tick();
  }

  stop(): void {
    cancelAnimationFrame(this.frame);
    this.stream?.getTracks().forEach((track) => track.stop());
    this.stream = null;
    this.frame = 0;
  }

  private async detectNative(video: HTMLVideoElement): Promise<string | null> {
    try {
      const hits = await this.detector!.detect(video);
      return hits.length ? hits[0].rawValue : null;
    } catch {
      return null;
    }
  }

  private detectFallback(
    video: HTMLVideoElement,
    context: CanvasRenderingContext2D | null,
  ): string | null {
    if (!context || !video.videoWidth) return null;

    this.canvas.width = video.videoWidth;
    this.canvas.height = video.videoHeight;
    context.drawImage(video, 0, 0);

    const image = context.getImageData(0, 0, this.canvas.width, this.canvas.height);
    const hit = jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
    return hit ? hit.data : null;
  }
}

/**
 * A bare Spotify track id: 22 base62 characters and nothing else.
 *
 * The length is not merely a convention here. A card is printed as a QR
 * version 3 symbol at level H, which holds 24 bytes, so a card physically
 * cannot carry more than this — and every deck that exists was printed after
 * the payload became the bare id.
 */
const BARE_ID = /^[A-Za-z0-9]{22}$/;

/**
 * Extracts a Spotify track id from whatever the camera read, or null when the
 * code was not one of ours. A card's QR is the bare 22-char id; a
 * `spotify:track:<id>` URI or an `open.spotify.com/track/<id>` link is taken
 * too, since the prefix states the intent. Case is preserved on purpose —
 * Spotify ids are case-sensitive.
 *
 * Anything else used to be passed through as if it were an id, so a poster, a
 * Wi-Fi code or a parcel label became `spotify:track:https://…` and came back
 * as Spotify's own refusal in English — or as a 404, which this app translates
 * into advice about picking a device. None of that is what went wrong.
 */
export function trackIdFromScan(value: string): string | null {
  const raw = value.trim();

  const uri = /spotify:track:([A-Za-z0-9]+)/.exec(raw);
  if (uri) return uri[1];

  const url = /open\.spotify\.com\/track\/([A-Za-z0-9]+)/.exec(raw);
  if (url) return url[1];

  return BARE_ID.test(raw) ? raw : null;
}
