/**
 * Room ids may contain characters that belong in a URL, such as `/`, spaces or `#`.
 * Keep the id in one path segment and decode it again on the room page: Next keeps an
 * encoded `%2F` encoded in `useParams`, so the raw value is not the room id.
 */
export function roomPath(roomId: string): string {
  return `/room/${encodeURIComponent(roomId)}`;
}

export function decodeRoomId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
