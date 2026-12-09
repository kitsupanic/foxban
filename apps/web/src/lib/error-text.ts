/** What a rate-limited (429) request tells people, in place of the API's internal "too many requests". */
export const TOO_MANY_ATTEMPTS = "Too many attempts. Try again later.";

/** What a server failure (5xx) tells people, in place of a method, URL and status. */
export const SERVER_FAILURE = "Something went wrong. Try again.";

/** What a request that never reached the server (fetch threw a TypeError) tells people, in place of the browser's text. */
export const UNREACHABLE = "Could not reach foxban. Check your connection and try again.";
