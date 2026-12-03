import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { Icon } from '../../core/icon';
import { Nav } from '../../core/nav';
import { DeckService } from '../../core/deck';
import { Diagnostics } from '../../core/diagnostics';
import type { Card, DraftCard } from '../../core/models';

@Component({
  selector: 'app-deck-builder',
  imports: [FormsModule, Icon],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './deck-builder.html',
  styleUrl: './deck-builder.css',
})
export class DeckBuilder {
  protected readonly deck = inject(DeckService);
  protected readonly nav = inject(Nav);
  private readonly diagnostics = inject(Diagnostics);
  private readonly router = inject(Router);

  readonly playlistUrl = signal('');
  readonly drafts = signal<DraftCard[]>([]);
  readonly loading = signal(false);
  readonly error = signal('');
  readonly notice = signal('');
  /** Set when the playlist was longer than one import carries. */
  readonly cut = signal('');
  readonly report = signal('');
  readonly diagnosing = signal(false);

  readonly suspectCount = computed(() => this.drafts().filter((d) => d.suspect).length);
  readonly ready = computed(() => this.drafts().filter((d) => d.year !== null).length);

  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    this.notice.set('');
    this.cut.set('');

    try {
      const { drafts, truncated } = await this.deck.fromPlaylist(this.playlistUrl());
      if (drafts.length === 0) {
        this.error.set('Geen afspeelbare nummers gevonden in die afspeellijst.');
        return;
      }
      this.drafts.set(drafts);
      this.notice.set(
        `${drafts.length} nummers geladen. ${this.suspectCount()} hebben een tweede blik nodig.`,
      );
      if (truncated) {
        this.cut.set(
          `Deze afspeellijst is langer: alleen de eerste ${drafts.length} nummers zijn geladen. ` +
            'Zet de rest in een tweede afspeellijst als je die ook wilt printen.',
        );
      }
    } catch (error) {
      this.error.set(error instanceof Error ? error.message : 'Kon die afspeellijst niet lezen.');
    } finally {
      this.loading.set(false);
    }
  }

  /** Asks Spotify the same questions one at a time, to place the blame. */
  async diagnose(): Promise<void> {
    this.diagnosing.set(true);
    this.report.set('');
    try {
      this.report.set(await this.diagnostics.run(this.playlistUrl()));
    } catch (error) {
      this.report.set(error instanceof Error ? error.message : 'De controle zelf is mislukt.');
    } finally {
      this.diagnosing.set(false);
    }
  }

  updateYear(id: string, raw: string): void {
    const year = Number.parseInt(raw, 10);
    this.drafts.update((list) =>
      list.map((draft) =>
        draft.id === id ? { ...draft, year: Number.isFinite(year) ? year : null } : draft,
      ),
    );
  }

  updateTitle(id: string, raw: string): void {
    this.drafts.update((list) =>
      list.map((draft) => (draft.id === id ? { ...draft, title: raw } : draft)),
    );
  }

  remove(id: string): void {
    this.drafts.update((list) => list.filter((draft) => draft.id !== id));
  }

  /** Hands the reviewed cards to the print page. Nothing is saved — the cards
   *  live in memory only, so a card's QR carries everything the game needs. */
  make(): void {
    const cards: Card[] = this.drafts()
      .filter((draft): draft is DraftCard & { year: number } => draft.year !== null)
      .map(({ id, uri, title, artist, year }) => ({ id, uri, title, artist, year }));

    this.deck.set(cards);
    void this.router.navigate(['/print']);
  }
}
