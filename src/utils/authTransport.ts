/**
 * How the connect-time token reaches the server:
 *  - `'query'`         — `?token=…` in the WebSocket URL (default; works everywhere,
 *                        but URLs end up in proxy/server/CDN access logs)
 *  - `'subprotocol'`   — an extra `Sec-WebSocket-Protocol` value (`<prefix><token>`);
 *                        keeps the token out of the URL. The server MUST echo one
 *                        offered subprotocol back or the browser aborts the handshake.
 *  - `'first-message'` — token-free URL; the first frame on the open socket is the
 *                        `auth-login` frame (built via `frameBuilder` + outgoing
 *                        middleware). The token never touches the handshake at all.
 */
export type AuthTransport = 'query' | 'subprotocol' | 'first-message';

export const DEFAULT_SUBPROTOCOL_PREFIX = 'bearer.';

/** What a socket needs to open one connection. */
export interface ConnectParams {
  url: string;
  protocols: string[];
  /** Frame to send before anything else once the socket opens (first-message). */
  firstMessage?: unknown;
}

export interface AuthTransportOptions {
  url: string;
  protocols: string[];
  /** Resolved token, or undefined when the app configured none. */
  token: string | undefined;
  transport: AuthTransport;
  /** Query parameter name (query transport). */
  authParam: string;
  /** Prefix for the subprotocol value (subprotocol transport). */
  subprotocolPrefix: string;
  /** Builds the wire auth frame (first-message transport); `null` = dropped. */
  buildAuthFrame?: (token: string) => unknown;
}

/** RFC 6455 / RFC 7230 `token` characters — the only ones allowed in a subprotocol. */
const SUBPROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Combine the connect URL, subprotocols and token according to `transport`.
 * Throws (never including the token in the message) if the token can't be
 * carried by the chosen transport; callers treat that like an auth failure.
 */
export function applyAuthTransport(o: AuthTransportOptions): ConnectParams {
  if (!o.token) return { url: o.url, protocols: o.protocols };

  switch (o.transport) {
    case 'query': {
      // WebSocket URLs (ws://, wss://) aren't fully supported by the URL API:
      // convert to http(s) for parsing, then back.
      const parsed = new URL(o.url.replace(/^ws(s?):\/\//, 'http$1://'));
      parsed.searchParams.set(o.authParam, o.token);
      return { url: parsed.toString().replace(/^http(s?):\/\//, 'ws$1://'), protocols: o.protocols };
    }
    case 'subprotocol': {
      const value = `${o.subprotocolPrefix}${o.token}`;
      if (!SUBPROTOCOL_TOKEN.test(value)) {
        throw new TypeError(
          'authTransport "subprotocol": the token contains characters not allowed in a WebSocket ' +
            'subprotocol (only RFC 7230 token characters: letters, digits and !#$%&\'*+-.^_`|~). ' +
            'Use a base64url-encoded token or authTransport "first-message".',
        );
      }
      return { url: o.url, protocols: [...o.protocols, value] };
    }
    case 'first-message': {
      if (!o.buildAuthFrame) throw new TypeError('authTransport "first-message" requires buildAuthFrame');
      const frame = o.buildAuthFrame(o.token);
      if (frame === null || frame === undefined) {
        throw new Error('authTransport "first-message": the auth frame was dropped by frameBuilder/middleware');
      }
      return { url: o.url, protocols: o.protocols, firstMessage: frame };
    }
    default:
      throw new TypeError(`Unknown authTransport "${String(o.transport)}"`);
  }
}
