import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import { DeckService, MAX_CARDS, cleanTitle, trackId } from './deck';
import { SpotifyApi } from './spotify-api';

/** A page of 50 playable tracks, numbered so every uri is distinct. */
function page(from: number, next: string | null) {
  return {
    items: Array.from({ length: 50 }, (_, index) => ({
      item: {
        uri: `spotify:track:${String(from + index).padStart(22, 'x')}`,
        name: `Nummer ${from + index}`,
        artists: [{ name: 'Iemand' }],
        album: { name: 'Album', release_date: '1999-05-04', release_date_precision: 'day' },
      },
    })),
    next,
  };
}

function deckWith(request: (path: string) => Promise<unknown>): DeckService {
  TestBed.configureTestingModule({
    providers: [{ provide: SpotifyApi, useValue: { request } as unknown as SpotifyApi }],
  });
  return TestBed.inject(DeckService);
}

/**
 * An import stops at a cap, and stopping there looks exactly like a playlist
 * that ended — so whether anything was left behind has to come back with the
 * drafts, or the builder quietly prints part of a deck.
 */
describe('DeckService.fromPlaylist, the cap', () => {
  it('says so when the playlist runs past the cap', async () => {
    let served = 0;
    const deck = deckWith(() => {
      const from = served * 50;
      served++;
      // Always another page, so only the cap can stop the loop.
      return Promise.resolve(page(from, `https://api.spotify.com/v1/next/${served}`));
    });

    const { drafts, truncated } = await deck.fromPlaylist(
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
    );

    expect(drafts).toHaveLength(MAX_CARDS);
    expect(truncated).toBe(true);
  });

  it('stays quiet when the whole playlist fitted', async () => {
    const deck = deckWith(() => Promise.resolve(page(0, null)));

    const { drafts, truncated } = await deck.fromPlaylist('spotify:playlist:abc123');

    expect(drafts).toHaveLength(50);
    expect(truncated).toBe(false);
  });

  it('refuses something that is not a playlist link, in the app language', async () => {
    const deck = deckWith(() => Promise.resolve(null));

    await expect(deck.fromPlaylist('https://example.com/music')).rejects.toThrow(/afspeellijst/i);
  });

  it('counts a track listed twice once, and skips what has no album', async () => {
    const twice = {
      uri: 'spotify:track:4iV5W9uYEdYUVa79Axb7Rh',
      name: 'Hetzelfde nummer',
      artists: [{ name: 'Iemand' }],
      album: { name: 'Album', release_date: '1977-01-01', release_date_precision: 'day' },
    };
    const deck = deckWith(() =>
      Promise.resolve({
        items: [
          { item: twice },
          { item: twice },
          // A podcast episode: no album, so no release year to place on a timeline.
          { item: { uri: 'spotify:episode:zzz', name: 'Aflevering', artists: [] } },
        ],
        next: null,
      }),
    );

    const { drafts } = await deck.fromPlaylist('spotify:playlist:abc123');

    expect(drafts).toHaveLength(1);
    expect(drafts[0].year).toBe(1977);
  });
});

/**
 * The card face must not give the answer away, so Spotify's version tags come
 * off — but a year that is part of the title itself has to stay.
 */
describe('cleanTitle', () => {
  it('drops a remaster tail', () => {
    expect(cleanTitle('Bohemian Rhapsody - 2011 Remaster')).toBe('Bohemian Rhapsody');
  });

  it('drops any bracketed group', () => {
    expect(cleanTitle('Perfect (feat. Beyoncé) [Live]')).toBe('Perfect');
  });

  it('keeps a year that is the title', () => {
    expect(cleanTitle('1999')).toBe('1999');
  });

  it('reads an ampersand as a comma', () => {
    expect(cleanTitle('Us & Them')).toBe('Us, Them');
  });

  it('never returns nothing, however much it would strip', () => {
    expect(cleanTitle('(Remastered)')).toBe('(Remastered)');
  });
});

describe('trackId', () => {
  it('takes the bare id off a uri, which is what the QR carries', () => {
    expect(trackId('spotify:track:4iV5W9uYEdYUVa79Axb7Rh')).toBe('4iV5W9uYEdYUVa79Axb7Rh');
  });
});
