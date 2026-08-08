#!/usr/bin/env node
/*
 * Pre-publish guard.
 *
 * The public Store build lives on the `main` branch; the full internal build
 * (extra lyrics providers, the Apple Music API/auth surface, dev docs/tests)
 * lives on `dev` and must NEVER be published. This refuses to publish unless
 * you're on `main` with a clean working tree, so you can't accidentally ship
 * the dev build or an uncommitted state.
 *
 * Wired into `npm run publish` ahead of `ray publish`.
 */
const { execSync } = require("child_process");

const PUBLIC_BRANCH = "main";

function git(args) {
  return execSync(`git ${args}`, { encoding: "utf8" }).trim();
}

let branch;
try {
  branch = git("rev-parse --abbrev-ref HEAD");
} catch {
  console.error("✖ Publish guard: not a git repository (cannot verify branch).");
  process.exit(1);
}

if (branch !== PUBLIC_BRANCH) {
  console.error(
    `✖ Refusing to publish from "${branch}". Switch to "${PUBLIC_BRANCH}" (the clean public branch) before publishing.`,
  );
  process.exit(1);
}

if (git("status --porcelain")) {
  console.error("✖ Refusing to publish with uncommitted changes. Commit or stash them first.");
  process.exit(1);
}

console.log(`✓ Publish guard passed (branch: ${branch}, clean tree).`);
