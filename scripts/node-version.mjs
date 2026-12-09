import { readFileSync } from "node:fs";

// Fix #27 (SEC-02): the backend runs on the Node major in .nvmrc (22) on Railway and in CI.
// The test run refuses any other Node, so a local pass means the same thing as a CI pass.
// (npm's engine-strict can't do this: it also checks dependencies, and @firebase/database,
// pulled in by firebase-admin 14 but never loaded here, declares Node >=24.12.)

export function wantedNodeMajor() {
  return readFileSync(new URL("../.nvmrc", import.meta.url), "utf8").trim();
}

export function nodeVersionProblem(version = process.versions.node, wanted = wantedNodeMajor()) {
  const major = String(version).replace(/^v/, "").split(".")[0];
  if (major === wanted) return null;
  return `This backend runs on Node ${wanted} (see .nvmrc), but this is Node ${version}. `
    + `Switch with "fnm use" (or "nvm use") in this folder, then run it again.`;
}
