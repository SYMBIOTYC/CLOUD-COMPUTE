import { verifyGitHubActionsOidc } from "../control-plane/github-oidc.mjs";
import { BrowserSessionStore } from "./session-store.mjs";

export { BrowserSessionStore };

const RUNNER_REPOSITORY = "SYMBIOTYC/CLOUD-COMPUTE";
const RUNNER_WORKFLOW = "ubuntu-browser-desktop.yml";
const RUNNER_REF = "main";