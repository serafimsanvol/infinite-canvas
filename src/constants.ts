// Classic r/place 2017 16-color palette; index 0 is the default untouched background.
export const PALETTE = [
  '#FFFFFF', // 0: white
  '#E4E4E4', // 1: light gray
  '#888888', // 2: gray
  '#222222', // 3: black
  '#FFA7D1', // 4: pink
  '#E50000', // 5: red
  '#E59500', // 6: orange
  '#A06A42', // 7: brown
  '#E5D900', // 8: yellow
  '#94E044', // 9: lime
  '#02BE01', // 10: green
  '#00D3DD', // 11: cyan
  '#0083C7', // 12: blue
  '#0000EA', // 13: dark blue
  '#CF6EE4', // 14: magenta
  '#820080', // 15: purple
] as const;

export const PALETTE_SIZE = PALETTE.length;

export const CHUNK_SIZE = 128;
export const CHUNK_PIXELS = CHUNK_SIZE * CHUNK_SIZE;
export const CHUNK_BYTE_LENGTH = CHUNK_PIXELS / 2;

export const INT32_MIN = -2_147_483_648;
export const INT32_MAX = 2_147_483_647;

export const CHUNK_COORD_MIN = Math.floor(INT32_MIN / CHUNK_SIZE);
export const CHUNK_COORD_MAX = Math.floor(INT32_MAX / CHUNK_SIZE);

export const MAX_VISIBLE_PIXELS = 150_000;
export const MIN_ZOOM = 4;
export const MAX_CHUNKS_PER_REQUEST = 36;
export const MAX_JSON_BODY_BYTES = 1_024;

export const PIXELS_PUBSUB_CHANNEL = 'pixels:updates';
export const SSE_KEEPALIVE_MS = 15_000;
export const SSE_RETRY_MIN_MS = 500;
export const SSE_RETRY_MAX_MS = 2_500;
