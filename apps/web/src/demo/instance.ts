import { createDemoServer } from "./server";

/** The page's one demo server, over the visitor's localStorage. */
export const demoServer = createDemoServer({ storage: localStorage });
