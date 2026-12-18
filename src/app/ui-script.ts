/**
 * The browser client is one inline <script> with no imports and no build step.
 * Fragments live in separate files only to keep every source file short; they
 * share one scope when concatenated (function declarations hoist across them).
 */
import { CORE } from "./ui-script-core.ts";
import { RENDER } from "./ui-script-render.ts";
import { VIEWS } from "./ui-script-views.ts";
import { EVENTS } from "./ui-script-events.ts";

export const CLIENT_SCRIPT = [CORE, RENDER, VIEWS, EVENTS].join("\n");
