/**
 * The address `serve` listens on. Its own file, with no imports, so `up` can ask where a board
 * listens (to check it is serving) without loading Board and pg.
 */

const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"])

/**
 * Where to listen when nothing says: always this machine only. The URL's own address when it is a
 * loopback one (so `http://[::1]:8788` is served on ::1), else 127.0.0.1: a public URL (a tailnet
 * name, a domain) never widens the listener by itself.
 */
export const defaultHostname = (url: string): string => {
  const host = new URL(url).hostname
  return loopback.has(host) && host !== "localhost" ? host.replace(/^\[|\]$/g, "") : "127.0.0.1"
}

/** Where `serve` listens: the `hostname` asked for (a Tailscale address, 0.0.0.0), else `defaultHostname`. */
export const listenHostname = (options: { readonly url: string; readonly hostname?: string | undefined }): string =>
  options.hostname ?? defaultHostname(options.url)
