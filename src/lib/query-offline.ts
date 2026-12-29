/**
 * For a list that says when it could not be loaded. By default a query sent offline waits for the connection without a
 * word: the list would stay on "Loading…", or look empty. With these options it fails like any other read, and is read
 * again when the connection is back.
 */
export const FAILS_OFFLINE = { networkMode: "always", refetchOnReconnect: true } as const;
