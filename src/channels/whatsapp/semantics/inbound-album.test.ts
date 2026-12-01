import { describe, expect, it } from "bun:test";
import {
  ALBUM_TRACK_TTL_MS,
  AlbumTracker,
  formatAlbumNote,
  readAlbumEnvelope,
  readAlbumItem,
} from "./inbound-album.js";

// Shapes copied from the Omni payload of the 01/12 album (ids replaced, no phone numbers).
const envelopePayload = {
  key: { id: "ENV-1", fromMe: false, addressingMode: "lid" },
  isGroup: true,
  message: { albumMessage: { expectedImageCount: 2, expectedVideoCount: 0 }, messageContextInfo: {} },
};
const itemPayload = {
  key: { id: "ITEM-1", fromMe: false, addressingMode: "lid" },
  isGroup: true,
  message: {
    imageMessage: { width: 900, height: 1600, mimetype: "image/jpeg", fileLength: "170724" },
    messageContextInfo: {
      messageAssociation: { associationType: "MEDIA_ALBUM", parentMessageKey: { id: "ENV-1", fromMe: true } },
    },
  },
};

describe("readAlbumEnvelope", () => {
  it("reads the expected counts from the provider payload", () => {
    expect(readAlbumEnvelope(envelopePayload)).toEqual({ expectedImages: 2, expectedVideos: 0 });
  });

  it("looks through the ephemeral wrapper of disappearing-message chats", () => {
    const wrapped = { message: { ephemeralMessage: { message: envelopePayload.message } } };
    expect(readAlbumEnvelope(wrapped)).toEqual({ expectedImages: 2, expectedVideos: 0 });
  });

  it("reads the payload whatever text the gateway puts on the envelope", () => {
    expect(readAlbumEnvelope(envelopePayload, { type: "unknown", text: "some other gateway wording" })).toEqual({
      expectedImages: 2,
      expectedVideos: 0,
    });
    expect(readAlbumEnvelope(envelopePayload, null)).toEqual({ expectedImages: 2, expectedVideos: 0 });
  });

  it("falls back to the gateway text when the payload is missing", () => {
    expect(readAlbumEnvelope(undefined, { type: "unknown", text: "Unknown message type: albumMessage" })).toEqual({
      expectedImages: 0,
      expectedVideos: 0,
    });
  });

  it("is not fooled by a person typing the gateway text, or by other unknown types", () => {
    expect(readAlbumEnvelope(undefined, { type: "text", text: "Unknown message type: albumMessage" })).toBeNull();
    expect(
      readAlbumEnvelope(undefined, { type: "unknown", text: "Unknown message type: pollUpdateMessage" }),
    ).toBeNull();
    expect(readAlbumEnvelope(itemPayload)).toBeNull();
  });
});

describe("readAlbumItem", () => {
  it("reads the parent album of an item", () => {
    expect(readAlbumItem(itemPayload)).toEqual({ parentId: "ENV-1" });
  });

  it("accepts the numeric enum value", () => {
    const numeric = {
      message: {
        imageMessage: {},
        messageContextInfo: { messageAssociation: { associationType: 1, parentMessageKey: { id: "ENV-2" } } },
      },
    };
    expect(readAlbumItem(numeric)).toEqual({ parentId: "ENV-2" });
  });

  it("ignores other associations and plain media", () => {
    const other = {
      message: {
        imageMessage: {},
        messageContextInfo: { messageAssociation: { associationType: "MOTION_PHOTO", parentMessageKey: { id: "X" } } },
      },
    };
    expect(readAlbumItem(other)).toBeNull();
    expect(readAlbumItem({ message: { imageMessage: {} } })).toBeNull();
    expect(readAlbumItem(undefined)).toBeNull();
  });
});

describe("AlbumTracker", () => {
  it("numbers the items against the envelope count, and keeps a redelivered item's position", () => {
    const tracker = new AlbumTracker(() => 1_000);
    tracker.recordEnvelope("chat", "ENV-1", { expectedImages: 2, expectedVideos: 1 });
    expect(tracker.recordItem("chat", "ENV-1", "A")).toEqual({ index: 1, total: 3 });
    expect(tracker.recordItem("chat", "ENV-1", "B")).toEqual({ index: 2, total: 3 });
    expect(tracker.recordItem("chat", "ENV-1", "A")).toEqual({ index: 1, total: 3 });
  });

  it("numbers the items without claiming a total when the envelope was not seen (restart)", () => {
    const tracker = new AlbumTracker(() => 1_000);
    expect(tracker.recordItem("chat", "ENV-9", "A")).toEqual({ index: 1, total: 0 });
    expect(tracker.recordItem("chat", "ENV-9", "B")).toEqual({ index: 2, total: 0 });
    expect(formatAlbumNote(tracker.recordItem("chat", "ENV-9", "B"))).toBe("[Album item 2]");
  });

  it("keeps albums of different chats apart and forgets old ones", () => {
    let now = 1_000;
    const tracker = new AlbumTracker(() => now);
    tracker.recordEnvelope("chat-a", "ENV-1", { expectedImages: 2, expectedVideos: 0 });
    expect(tracker.recordItem("chat-b", "ENV-1", "A")).toEqual({ index: 1, total: 0 });
    now += ALBUM_TRACK_TTL_MS + 1;
    expect(tracker.recordItem("chat-a", "ENV-1", "A")).toEqual({ index: 1, total: 0 });
  });
});

describe("formatAlbumNote", () => {
  it("says the position when it is known", () => {
    expect(formatAlbumNote({ index: 2, total: 3 })).toBe("[Album item 2 of 3]");
    expect(formatAlbumNote({ index: 2, total: 0 })).toBe("[Album item 2]");
    expect(formatAlbumNote(null)).toBe("[Album item]");
  });
});
