import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { nodeVersionProblem } from "../scripts/node-version.mjs";

// Fix #27 (SEC-02): every place that picks the backend's Node version says 22, so a
// laptop, CI and Railway run the same Node. Bumping one without the others fails here.

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), "utf8");
const MAJOR = "22";

test(".nvmrc and package.json engines pin Node 22", async () => {
  assert.equal((await read(".nvmrc")).trim(), MAJOR);
  assert.equal(JSON.parse(await read("package.json")).engines.node, `>=${MAJOR} <${Number(MAJOR) + 1}`);
});

test("the test run refuses any Node other than the one in .nvmrc", async () => {
  assert.equal(nodeVersionProblem("22.24.0"), null);
  assert.equal(nodeVersionProblem("v22.0.1"), null);
  assert.match(nodeVersionProblem("24.22.0"), /runs on Node 22 \(see \.nvmrc\), but this is Node 24\.22\.0.*fnm use/);
  assert.match(nodeVersionProblem("20.18.0"), /but this is Node 20\.18\.0/);
  // The check runs before any test file is collected.
  const runner = await read("scripts/test.mjs");
  assert.ok(runner.indexOf("nodeVersionProblem()") > 0 && runner.indexOf("nodeVersionProblem()") < runner.indexOf("spawnSync("));
});

test("the Dockerfile Railway builds uses Node 22 and exposes the app's default port", async () => {
  const dockerfile = await read("Dockerfile");
  const images = [...dockerfile.matchAll(/^FROM\s+node:(\S+)/gim)].map((match) => match[1]);
  assert.ok(images.length > 0, "the Dockerfile should build from a node image");
  for (const tag of images) assert.match(tag, new RegExp(`^${MAJOR}(?:[.-]|$)`), `node:${tag}`);
  const defaultPort = /const PORT = Number\(process\.env\.PORT \|\| (\d+)\)/.exec(await read("index.js"))?.[1];
  assert.ok(defaultPort, "index.js should have a default PORT");
  assert.deepEqual([...dockerfile.matchAll(/^EXPOSE\s+(\d+)/gim)].map((match) => match[1]), [defaultPort]);
});

test("every CI job sets up Node 22", async () => {
  const workflow = await read(".github/workflows/deploy-production.yml");
  const versions = [...workflow.matchAll(/node-version:\s*['"]?([^'"\s]+)/g)].map((match) => match[1]);
  assert.ok(versions.length > 0, "the workflow should set node-version");
  assert.deepEqual([...new Set(versions)], [MAJOR]);
});
