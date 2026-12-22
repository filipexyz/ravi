import { registerProviderReadOnlyActions } from "../../credentials/broker.js";

/**
 * The YouTube client's reads, by the exact action names it passes to the
 * broker (`src/apps/youtube/client.ts`). The broker treats any action it does
 * not know as a read as sensitive; without this list every query but
 * `channels.info` would be refused in an agent turn. Writes stay sensitive:
 * `comments.reply`, `playlistItems.create`, `playlistItems.delete`,
 * `playlists.create`, `playlists.delete`, `videos.delete`, `videos.update`.
 */
export const YOUTUBE_READ_ACTIONS: readonly string[] = [
  "analytics.query",
  "captions.download",
  "captions.list",
  "channels.info",
  "comments.list",
  "playlistItems.list",
  "playlists.list",
  "search.list",
  "subscriptions.list",
  "videoCategories.list",
  "videos.get-for-update",
  "videos.list",
];

/** Declared for this provider only. Idempotent; the daemon calls it at boot and the client when it loads. */
export function registerYouTubeProviderReads(): void {
  registerProviderReadOnlyActions("youtube", YOUTUBE_READ_ACTIONS);
}
