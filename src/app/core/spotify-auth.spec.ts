import { TestBed } from '@angular/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpotifyAuth } from './spotify-auth';

/**
 * What happens when a refresh is refused.
 *
 * Spotify has expired refresh tokens after six months since June 2026, so
 * every player reaches this path eventually rather than only on a revoke: the
 * token endpoint answers `invalid_grant` and nothing but a new sign-in fixes
 * it. The app used to keep the dead token, keep reporting itself connected,
 * and fail every call in Spotify's own English from screens the guard still
 * let the player onto.
 */
describe('SpotifyAuth, a refresh that is refused', () => {
  /** A response with only the parts `postToken` reads. */
  function reply(status: number, body: string): Response {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: () => Promise.resolve(body),
    } as unknown as Response;
  }

  /** An app that is signed in, holds an expired access token, and talks to the
      given stand-in for Spotify. */
  function connected(answer: () => Response): SpotifyAuth {
    localStorage.clear();
    localStorage.setItem('mixtape.refresh', JSON.stringify('refresh-1'));
    localStorage.setItem('mixtape.access', JSON.stringify('stale-access'));
    // Already expired, so the next token() has to refresh.
    localStorage.setItem('mixtape.expires', JSON.stringify(0));

    vi.stubGlobal('fetch', vi.fn(answer));
    TestBed.configureTestingModule({});
    return TestBed.inject(SpotifyAuth);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('signs out when the refresh token is dead', async () => {
    const auth = connected(() =>
      reply(
        400,
        JSON.stringify({ error: 'invalid_grant', error_description: 'Refresh token revoked' }),
      ),
    );
    expect(auth.connected()).toBe(true);

    // The message is the app's own, in the app's language, and says what to do.
    await expect(auth.token()).rejects.toThrow(/verlopen/i);

    expect(auth.connected()).toBe(false);
    expect(localStorage.getItem('mixtape.refresh')).toBeNull();
  });

  it('keeps the login when the refresh merely failed', async () => {
    const auth = connected(() => reply(500, JSON.stringify({ error: 'server_error' })));

    await expect(auth.token()).rejects.toThrow();

    // A fault at Spotify is worth retrying; signing out would throw away a
    // token that is still good.
    expect(auth.connected()).toBe(true);
    expect(localStorage.getItem('mixtape.refresh')).not.toBeNull();
  });

  it('reports a refusal that did not arrive as JSON', async () => {
    const auth = connected(() => reply(502, '<html>Bad gateway</html>'));

    // Parsing the gateway page as a token response used to throw a SyntaxError,
    // which reads as a bug here rather than a fault there.
    await expect(auth.token()).rejects.toThrow(/502/);
    expect(auth.connected()).toBe(true);
  });

  it('refreshes once when two callers ask at the same moment', async () => {
    let calls = 0;
    const auth = connected(() => {
      calls++;
      return reply(
        200,
        JSON.stringify({ access_token: 'fresh', refresh_token: 'refresh-2', expires_in: 3600 }),
      );
    });

    // What the Play screen does: the Web API wrapper and the Web Playback SDK
    // each ask for a token. A PKCE refresh token is rotated on use, so two
    // requests carrying the same one race to replace it.
    const [first, second] = await Promise.all([auth.token(), auth.token()]);

    expect(calls).toBe(1);
    expect(first).toBe('fresh');
    expect(second).toBe('fresh');
    // The rotated token replaces the one that was just spent.
    expect(localStorage.getItem('mixtape.refresh')).toBe(JSON.stringify('refresh-2'));
  });
});
