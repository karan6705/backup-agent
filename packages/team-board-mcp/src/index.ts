import { fileURLToPath } from 'node:url';

export * from './limits.js';
export * from './schemas.js';
export * from './envelope.js';
export * from './wire.js';
export { BoardServer, BoardError, type BoardHandler, type BoardIdentity } from './board-server.js';
export { callBoard, startShim, parseShimArgs, type ShimOptions } from './shim.js';
/** The built shim the daemon puts in an agent's MCP config. */
export const SHIM_MAIN = fileURLToPath(new URL('./shim-main.js', import.meta.url));
