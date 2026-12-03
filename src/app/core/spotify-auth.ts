import { Injectable, signal } from '@angular/core';
import { BUILT_IN_CLIENT_ID } from './config';
import { read, remove, write } from './storage';

const AUTHORIZE = 'https://accounts.spotify.com/authorize';
const TOKEN = 'https://accounts.spotify.com/api/token';

export const REQUIRED_SCOPES = [
  'user-read-playback-state',
  'user-modify-playback-state',
  'playlist-read-private',
  'playlist-read-collaborative',
  // Required by the Web Playback SDK, which is the only thing that can use it,
  // and only on Premium. Asked for ahead of the SDK itself so a reconnect made
  // now already carries it; nothing breaks while it goes unused.
  'streaming',
  // Exposes `product` on /me, so "this needs Premium" can be said outright
  // instead of surfacing as an opaque playback failure.
  'user-read-private',
  // Not needed by anything this app calls, but the SDK reads the profile
  // during its handshake and raises `authentication_error: Invalid token
  // scopes` without it — observed on the spike, which still reached `ready`
  // and played, so the error is noise rather than a failure. Noise that fires
  // on every init would mask a real one later.
  'user-read-email',
];

const SCOPES = REQUIRED_SCOPES.join(' ');

/**
 * A token request Spotify refused, carrying the code it gave as well as the
 * sentence. The code is what tells a dead refresh token (`invalid_grant`,
 * which only a new sign-in fixes) from a fault worth retrying.
 */
class TokenError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

@Injectable({ providedIn: 'root' })
export class SpotifyAuth {
  /**
   * The address Spotify redirects back to, and the address the QR codes encode.
   *
   * Spotify rejects "localhost" outright: during local development the app must
   * be reached at http://127.0.0.1:5200/ and that exact string must be registered
   * as a Redirect URI in the developer dashboard.
   */
  readonly redirectUri = new URL(document.baseURI).toString();

  readonly connected = signal(this.hasRefreshToken());

  /** The refresh in flight, shared by every caller that asks meanwhile. */
  private refreshing: Promise<void> | null = null;

  /**
   * A stored id wins over the built-in one, so a deployed copy can still be
   * pointed at a different Spotify app from the setup screen.
   */
  clientId(): string {
    return read<string>('clientId', '') || BUILT_IN_CLIENT_ID;
  }

  /** True when the app ships with an id and need not ask for one. */
  hasBuiltInClientId(): boolean {
    return BUILT_IN_CLIENT_ID.length > 0;
  }

  /**
   * The scopes Spotify actually granted, which is not always the set we asked
   * for: a refreshed token keeps the scopes of the original consent, so adding
   * a scope to the list above does nothing until the user reconnects.
   */
  grantedScopes(): string[] {
    return read<string>('scope', '').split(' ').filter(Boolean);
  }

  private hasRefreshToken(): boolean {
    return read<string>('refresh', '').length > 0;
  }

  /** Kicks off the Authorization Code + PKCE flow by navigating to Spotify. */
  async begin(clientId: string): Promise<void> {
    const verifier = randomString(64);
    write('clientId', clientId);
    write('verifier', verifier);

    const challenge = base64Url(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)),
    );

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      scope: SCOPES,
    });

    location.href = `${AUTHORIZE}?${params.toString()}`;
  }

  /** Completes the flow with the ?code= Spotify sent us back. */
  async exchangeCode(code: string): Promise<void> {
    const data = await this.postToken({
      client_id: this.clientId(),
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
      code_verifier: read<string>('verifier', ''),
    });
    this.store(data);
    remove('verifier');
  }

  /**
   * Refreshes the access token, once at a time.
   *
   * Two things ask for a token independently — the Web API wrapper and the
   * Web Playback SDK — and on the Play screen they can ask within the same
   * moment. A PKCE refresh token is rotated on use, so two requests sent with
   * the same one race to replace it, and the slower answer can store a token
   * Spotify has already retired. Callers arriving mid-flight share the one
   * request instead.
   */
  async refresh(): Promise<void> {
    const inFlight = this.refreshing;
    if (inFlight) return inFlight;

    const attempt = this.runRefresh();
    this.refreshing = attempt;
    try {
      await attempt;
    } finally {
      if (this.refreshing === attempt) this.refreshing = null;
    }
  }

  private async runRefresh(): Promise<void> {
    const refreshToken = read<string>('refresh', '');
    if (!refreshToken) throw new Error('Niet verbonden met Spotify.');

    let data: TokenResponse;
    try {
      data = await this.postToken({
        client_id: this.clientId(),
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      });
    } catch (error) {
      if (error instanceof TokenError && error.code === 'invalid_grant') {
        /*
         * The refresh token is dead — revoked, or past the six months Spotify
         * has given one since June 2026 — and nothing but a fresh sign-in
         * replaces it. Left in storage it keeps `connected` true, so the
         * guard admits the player to screens where every call then fails in
         * Spotify's own English, with the one cure (reconnecting) behind a
         * setup screen the app no longer thinks is needed.
         */
        this.signOut();
        throw new Error(
          'De koppeling met Spotify is verlopen. Verbind opnieuw om verder te spelen.',
        );
      }
      // Everything else — no network, a 500, a rate limit — leaves the login
      // alone: it is worth retrying, and signing out would lose a good token.
      throw error;
    }
    this.store(data);
  }

  /** A valid access token, refreshed first if it is about to expire. */
  async token(): Promise<string> {
    if (Date.now() > read<number>('expires', 0)) await this.refresh();
    return read<string>('access', '');
  }

  signOut(): void {
    ['access', 'refresh', 'expires', 'scope'].forEach(remove);
    this.connected.set(false);
  }

  private async postToken(fields: Record<string, string>): Promise<TokenResponse> {
    let response: Response;
    try {
      response = await fetch(TOKEN, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
    } catch {
      throw new Error(
        'Kan Spotify niet bereiken. Controleer je verbinding en probeer het opnieuw.',
      );
    }

    // Read the body as text first: Spotify answers a rate limit or a gateway
    // fault with HTML, and parsing that as a token response threw a
    // SyntaxError that reads like a bug here rather than a refusal there.
    const text = await response.text();
    let data: TokenResponse | null = null;
    try {
      data = text ? (JSON.parse(text) as TokenResponse) : null;
    } catch {
      data = null;
    }

    if (!response.ok || !data?.access_token) {
      throw new TokenError(
        data?.error_description ??
          data?.error ??
          `Spotify weigerde de login (${response.status}). Controleer of het redirect-adres exact overeenkomt.`,
        data?.error ?? '',
      );
    }
    return data;
  }

  private store(data: TokenResponse): void {
    write('access', data.access_token);
    // Spotify rotates the refresh token on use and does not promise one in
    // every answer, so take a new one when it comes and keep the old one when
    // it does not.
    if (data.refresh_token) write('refresh', data.refresh_token);
    if (data.scope !== undefined) write('scope', data.scope);
    write('expires', Date.now() + (data.expires_in - 60) * 1000);
    this.connected.set(true);
  }
}

function randomString(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

function base64Url(buffer: ArrayBuffer): string {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
