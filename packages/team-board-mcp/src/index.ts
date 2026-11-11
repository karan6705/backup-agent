import { fileURLToPath } from 'node:url';

export * from './limits.js';
export * from './schemas.js';
export * from './envelope.js';
export * from './wire.js';
export { BoardServer, BoardError, type BoardHandler, type BoardIdentity, type BoardSecurityEvent } from './board-server.js';
export { BoardConnection, startShim, parseShimArgs, takeToken, type ShimArgs, type ShimOptions } from './shim.js';
/** The built shim the daemon puts in an agent's MCP config. */
export const SHIM_MAIN = fileURLToPath(new URL('./shim-main.js', import.meta.url));
