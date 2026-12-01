/**
 * WhatsApp media albums.
 *
 * WhatsApp sends an album as one envelope message (`albumMessage`, with the
 * expected image and video counts and no media) followed by one ordinary
 * media message per item. Each item carries
 * `messageContextInfo.messageAssociation` with `associationType: MEDIA_ALBUM`
 * and the envelope id as `parentMessageKey.id`. The items arrive seconds
 * apart, as the phone finishes uploading each one.
 *
 * The envelope is not a conversation turn: it has no content of its own. The
 * Omni gateway forwards it as `Unknown message type: albumMessage`, which used
 * to open a turn where the agent said nothing had arrived, before the photos
 * came. The native driver already drops it (`classify` in the sidecar has no
 * body for it), so dropping it on the Omni path keeps both transports the same.
 *
 * Each item is still delivered as its own message; this module only lets the
 * prompt say that the item belongs to an album, and how many items to expect.
 */

/** What the envelope says about the album. */
export interface AlbumEnvelope {
  expectedImages: number;
  expectedVideos: number;
}

/** The album an item belongs to. */
export interface AlbumItem {
  parentId: string;
}

const MEDIA_ALBUM_ASSOCIATION = "MEDIA_ALBUM";
/** `MessageAssociation.AssociationType.MEDIA_ALBUM` when the payload carries the enum number. */
const MEDIA_ALBUM_ASSOCIATION_NUMBER = 1;
/** Text the Omni gateway puts on an envelope it does not recognize. */
const OMNI_UNKNOWN_ALBUM_TEXT = /^Unknown message type: albumMessage(?:,|$)/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function count(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** The message body, looking through the ephemeral wrapper of disappearing-message chats. */
function messageBody(rawPayload: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const message = asRecord(rawPayload?.message);
  return asRecord(asRecord(message?.ephemeralMessage)?.message) ?? message;
}

/**
 * The album envelope this message is, or null. Reads the provider payload; when
 * the payload is missing, falls back to the text the Omni gateway gives the
 * envelope (counts unknown).
 */
export function readAlbumEnvelope(
  rawPayload: Record<string, unknown> | undefined,
  content?: { type?: string; text?: string } | null,
): AlbumEnvelope | null {
  const album = asRecord(messageBody(rawPayload)?.albumMessage);
  if (album) {
    return { expectedImages: count(album.expectedImageCount), expectedVideos: count(album.expectedVideoCount) };
  }
  if (content?.type === "unknown" && typeof content.text === "string" && OMNI_UNKNOWN_ALBUM_TEXT.test(content.text)) {
    return { expectedImages: 0, expectedVideos: 0 };
  }
  return null;
}

/** The album this media message belongs to, or null. */
export function readAlbumItem(rawPayload: Record<string, unknown> | undefined): AlbumItem | null {
  const association = asRecord(asRecord(messageBody(rawPayload)?.messageContextInfo)?.messageAssociation);
  if (!association) return null;
  const type = association.associationType;
  if (type !== MEDIA_ALBUM_ASSOCIATION && type !== MEDIA_ALBUM_ASSOCIATION_NUMBER) return null;
  const parentId = asRecord(association.parentMessageKey)?.id;
  return typeof parentId === "string" && parentId ? { parentId } : null;
}

interface TrackedAlbum {
  expected: number;
  seen: Set<string>;
  touchedAt: number;
}

/** How long an album is remembered after its last message. Items arrive within seconds to a minute. */
export const ALBUM_TRACK_TTL_MS = 30 * 60_000;
const MAX_TRACKED_ALBUMS = 500;

/**
 * Remembers, in memory, the albums seen recently, so an item can say which one
 * it is. Losing this state (a restart) only drops the numbering, never a message.
 */
export class AlbumTracker {
  private readonly albums = new Map<string, TrackedAlbum>();

  constructor(private readonly now: () => number = Date.now) {}

  private key(chatId: string, parentId: string): string {
    return `${chatId}\u0000${parentId}`;
  }

  private prune(): void {
    const cutoff = this.now() - ALBUM_TRACK_TTL_MS;
    for (const [key, album] of this.albums) {
      if (album.touchedAt < cutoff) this.albums.delete(key);
    }
    while (this.albums.size > MAX_TRACKED_ALBUMS) {
      const oldest = this.albums.keys().next().value;
      if (oldest === undefined) break;
      this.albums.delete(oldest);
    }
  }

  private entry(chatId: string, parentId: string): TrackedAlbum {
    const key = this.key(chatId, parentId);
    let album = this.albums.get(key);
    if (!album) {
      album = { expected: 0, seen: new Set(), touchedAt: this.now() };
      this.albums.set(key, album);
    }
    album.touchedAt = this.now();
    return album;
  }

  /** Records the envelope of an album. */
  recordEnvelope(chatId: string, parentId: string, envelope: AlbumEnvelope): void {
    this.prune();
    const album = this.entry(chatId, parentId);
    album.expected = envelope.expectedImages + envelope.expectedVideos;
  }

  /**
   * Records an item and returns its position among the items seen so far (1-based)
   * and the expected total, 0 when the envelope was not seen: the items seen so far
   * are not the album size, so the note must not claim one. A redelivered item
   * keeps its position.
   */
  recordItem(chatId: string, parentId: string, itemId: string): { index: number; total: number } {
    this.prune();
    const album = this.entry(chatId, parentId);
    album.seen.add(itemId);
    const index = [...album.seen].indexOf(itemId) + 1;
    return { index, total: album.expected > 0 ? Math.max(album.expected, album.seen.size) : 0 };
  }
}

/** The line the prompt adds to an album item. */
export function formatAlbumNote(position: { index: number; total: number } | null): string {
  if (!position || position.index <= 0) return "[Album item]";
  if (position.total <= 0) return `[Album item ${position.index}]`;
  return `[Album item ${position.index} of ${position.total}]`;
}

/** The tracker shared by the inbound paths of this process. */
export const inboundAlbums = new AlbumTracker();
