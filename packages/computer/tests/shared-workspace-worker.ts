import { DurableObject } from "cloudflare:workers";

export { SharedWorkspace } from "../src/mounts/providers/shared-workspace";

// The test runs a separate Workspace inside each of these objects.
export class Session extends DurableObject {}
