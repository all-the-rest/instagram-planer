/**
 * The browser client is one inline <script> with no imports and no build step.
 * Fragments live in separate files only to keep every source file short; they
 * share one scope when concatenated (function declarations hoist across them).
 */
import { CORE } from "./ui-script-core.ts";
import { RENDER } from "./ui-script-render.ts";
import { DECISIONS } from "./ui-script-decisions.ts";
import { ARCHIVE } from "./ui-script-archive.ts";
import { INFRA } from "./ui-script-infra.ts";
import { VIEWS } from "./ui-script-views.ts";
import { DRAFTS } from "./ui-script-drafts.ts";
import { PROPOSALS } from "./ui-script-proposals.ts";
import { PROFILE } from "./ui-script-profile.ts";
import { PROFILE_GRID } from "./ui-script-profile-grid.ts";
import { PROFILE_STAGE2 } from "./ui-script-profile-stage2.ts";
import { EVENTS } from "./ui-script-events.ts";

export const CLIENT_SCRIPT = [CORE, RENDER, DECISIONS, ARCHIVE, INFRA, VIEWS, DRAFTS, PROPOSALS, PROFILE, PROFILE_GRID, PROFILE_STAGE2, EVENTS].join("\n");
