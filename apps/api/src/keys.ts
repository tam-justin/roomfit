/**
 * Storage layout. Everything for a room lives under `rooms/{roomId}/` and is deleted with the room. The browser
 * uploads the video straight to its final key and the scan reads it from there; it is kept until the room is deleted.
 */
export const roomPrefix = (roomId: string) => `rooms/${roomId}/`;
export const videoKey = (roomId: string, ext: string) => `rooms/${roomId}/video.${ext}`;
export const attemptResultKey = (roomId: string, attemptId: string) => `rooms/${roomId}/attempts/${attemptId}/results.json`;
export const attemptFailureKey = (roomId: string, attemptId: string) => `rooms/${roomId}/attempts/${attemptId}/failure.json`;
/**
 * One thumbnail per layout version, under the room prefix (deleted with the room). The room points at a key only
 * after its file is written (`setThumbnail`, forward only), so a failed or slow write for an older version can
 * never replace the current picture or leave it pointing at a missing file.
 */
export const thumbnailPrefix = (roomId: string) => `rooms/${roomId}/thumbnails/`;
export const thumbnailKey = (roomId: string, version: number) => `${thumbnailPrefix(roomId)}v${version}.svg`;

const EXT: Record<string, string> = {
  "video/quicktime": "mov",
  "video/mp4": "mp4",
  "video/x-m4v": "m4v",
  "video/webm": "webm",
  "video/3gpp": "3gp",
};
export const videoExt = (contentType: string) => EXT[contentType.toLowerCase()] ?? "mov";
