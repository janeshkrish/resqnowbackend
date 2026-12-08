import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";

// Since the firebase-admin 14 upgrade, `npm audit` finds nothing at all. CI now stops on
// moderate advisories too, so a new one blocks the deploy instead of piling up unseen.

test("the deploy workflow refuses moderate, high and critical advisories", async () => {
  const workflow = await fs.readFile(new URL("../.github/workflows/deploy-production.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*run: npm audit --audit-level=moderate\s*$/m);
  assert.doesNotMatch(workflow, /--audit-level=(high|critical)/);
});

test("geoip-lite's database updater uses a rimraf without the glob advisory", async () => {
  // geoip-lite 2 needs Node 24 and the backend runs Node 22, so its old rimraf is replaced instead.
  const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.overrides?.["geoip-lite"]?.rimraf, "^6.1.4");
});
