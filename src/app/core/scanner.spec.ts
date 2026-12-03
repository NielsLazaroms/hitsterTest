import { describe, expect, it } from 'vitest';
import { trackIdFromScan } from './scanner';

/**
 * What comes off the camera is whatever happened to be in the frame. A card
 * carries the bare Spotify id and nothing else, so anything that is not one
 * has to be refused here: passed through, it became `spotify:track:<rubbish>`
 * and came back as Spotify's refusal in English — or as a 404, which the app
 * translates into advice about choosing a device, blaming the speaker for a
 * poster on the wall.
 */
describe('trackIdFromScan', () => {
  /** Spotify's own example id: 22 base62 characters, mixed case. */
  const ID = '4iV5W9uYEdYUVa79Axb7Rh';

  it('reads a card, which is the bare id', () => {
    expect(trackIdFromScan(ID)).toBe(ID);
  });

  it('ignores whitespace the decoder left around it', () => {
    expect(trackIdFromScan(`  ${ID}\n`)).toBe(ID);
  });

  it('keeps the case, because Spotify ids are case-sensitive', () => {
    expect(trackIdFromScan(ID)).not.toBe(ID.toLowerCase());
  });

  it('reads a spotify:track: uri, where the prefix states the intent', () => {
    expect(trackIdFromScan(`spotify:track:${ID}`)).toBe(ID);
  });

  it('reads an open.spotify.com link, query string and all', () => {
    expect(trackIdFromScan(`https://open.spotify.com/track/${ID}?si=abc123`)).toBe(ID);
  });

  it('refuses a link that has nothing to do with Spotify', () => {
    expect(trackIdFromScan('https://example.com/some/page')).toBeNull();
  });

  it('refuses a Wi-Fi code, the kind of thing a kitchen table holds', () => {
    expect(trackIdFromScan('WIFI:S:HomeNet;T:WPA;P:hunter2;;')).toBeNull();
  });

  it('refuses something of the wrong length for an id', () => {
    expect(trackIdFromScan(ID.slice(0, 21))).toBeNull();
    expect(trackIdFromScan(`${ID}x`)).toBeNull();
  });

  it('refuses an empty read', () => {
    expect(trackIdFromScan('   ')).toBeNull();
  });

  /**
   * Cards printed before August 2026 carried a link to the app rather than the
   * id. None exist, so this is refused rather than supported — and refusing it
   * says so, where passing it through said nothing.
   */
  it('refuses the card format that predates the bare id', () => {
    expect(trackIdFromScan(`https://mixtape.niels-lazaroms.nl/?t=${ID}`)).toBeNull();
  });
});
