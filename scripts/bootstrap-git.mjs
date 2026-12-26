#!/usr/bin/env node
// Craft a real .git object store for a tree downloaded as a tarball.
// Used only by scripts/sync-repo.sh when no git binary exists (preview
// image): the tarball carries the tracked files but no .git, and every
// git-aware step (fetch/reset, backup commit) is a no-op without the
// binary anyway. Writing loose objects with node stdlib (crypto+zlib)
// gives the worktree a valid checkout: if a git binary appears later,
// `git status` / fetch + `git reset --hard` work as usual (the crafted
// commit is a root commit of the same tree; the next real fetch/reset
// replaces it with the true upstream history).
//
// Usage: node scripts/bootstrap-git.mjs <worktree-root> <tree-dir> <remote-url>
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";

const [rootArg, srcArg, remoteUrl] = process.argv.slice(2);
if (!rootArg || !srcArg || !remoteUrl) {
  console.error("usage: bootstrap-git.mjs <worktree-root> <tree-dir> <remote-url>");
  process.exit(2);
}
const root = path.resolve(rootArg);
const src = path.resolve(srcArg);
const gitDir = path.join(root, ".git");
if (src === root || !fs.existsSync(src)) {
  console.error("bootstrap-git: source tree missing or same as worktree root");
  process.exit(2);
}

fs.rmSync(gitDir, { recursive: true, force: true });
for (const d of ["objects", "refs/heads", "refs/remotes/origin", "info", "hooks"]) {
  fs.mkdirSync(path.join(gitDir, d), { recursive: true });
}

function writeObject(type, payload) {
  const header = Buffer.from(type + " " + payload.length + "\0", "utf8");
  const full = Buffer.concat([header, payload]);
  const sha = crypto.createHash("sha1").update(full).digest("hex");
  const objPath = path.join(gitDir, "objects", sha.slice(0, 2), sha.slice(2));
  if (!fs.existsSync(objPath)) {
    fs.mkdirSync(path.dirname(objPath), { recursive: true });
    fs.writeFileSync(objPath, zlib.deflateSync(full));
  }
  return sha;
}

function writeTree(dir) {
  const entries = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === ".git") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sha = writeTree(full);
      if (sha) entries.push({ name: ent.name, mode: "40000", sha, sortKey: ent.name + "/" });
    } else if (ent.isSymbolicLink()) {
      const sha = writeObject("blob", Buffer.from(fs.readlinkSync(full), "utf8"));
      entries.push({ name: ent.name, mode: "120000", sha, sortKey: ent.name });
    } else if (ent.isFile()) {
      const mode = (fs.statSync(full).mode & 0o111) ? "100755" : "100644";
      const sha = writeObject("blob", fs.readFileSync(full));
      entries.push({ name: ent.name, mode, sha, sortKey: ent.name });
    }
    // Other types (fifo/socket/device) are not representable in a tree; skip.
  }
  if (!entries.length) return null;
  entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));
  const parts = [];
  for (const e of entries) {
    parts.push(Buffer.from(e.mode + " " + e.name + "\0", "utf8"), Buffer.from(e.sha, "hex"));
  }
  return writeObject("tree", Buffer.concat(parts));
}

const treeSha = writeTree(src);
if (!treeSha) {
  console.error("bootstrap-git: source tree is empty");
  process.exit(1);
}
const now = Math.floor(Date.now() / 1000);
const ident = "sync-repo bootstrap <sync-repo@localhost> " + now + " +0000";
const commitPayload = Buffer.from(
  "tree " + treeSha + "\n" +
  "author " + ident + "\n" +
  "committer " + ident + "\n" +
  "\n" +
  "bootstrap: crafted checkout from tarball (no git binary available)\n",
  "utf8"
);
const commitSha = writeObject("commit", commitPayload);
fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
fs.writeFileSync(path.join(gitDir, "refs", "heads", "main"), commitSha + "\n");
fs.writeFileSync(path.join(gitDir, "refs", "remotes", "origin", "main"), commitSha + "\n");
fs.writeFileSync(
  path.join(gitDir, "config"),
  "[core]\n" +
  "\trepositoryformatversion = 0\n" +
  "\tfilemode = true\n" +
  "[remote \"origin\"]\n" +
  "\turl = " + remoteUrl + "\n" +
  "\tfetch = +refs/heads/*:refs/remotes/origin/*\n" +
  "[branch \"main\"]\n" +
  "\tremote = origin\n" +
  "\tmerge = refs/heads/main\n"
);
fs.writeFileSync(
  path.join(gitDir, "description"),
  "Crafted by scripts/bootstrap-git.mjs (sync-repo tarball bootstrap). Real history arrives with the next git fetch.\n"
);
fs.writeFileSync(path.join(gitDir, "info", "exclude"), "");
console.log(commitSha);
