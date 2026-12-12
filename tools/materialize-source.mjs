#!/usr/bin/env node
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const repository = process.env.GITHUB_REPOSITORY;
const expectedSha = process.env.GITHUB_SHA;
const token = process.env.GITHUB_TOKEN;
const sourceRoot = path.resolve(process.cwd(), "transport-tree-build");
const apiRoot = "https://api.github.com";
const branch = "main";
const ignoredDirectories = new Set([".git", "node_modules", "dist", "coverage", ".cache"]);
const ignoredFiles = new Set([".env", ".DS_Store"]);

if (!repository || !expectedSha || !token) {
  throw new Error("GITHUB_REPOSITORY, GITHUB_SHA and GITHUB_TOKEN are required");
}

const [owner, repo] = repository.split("/");
if (!owner || !repo) throw new Error("GITHUB_REPOSITORY must have owner/name format");

async function api(method, endpoint, body) {
  const response = await fetch(apiRoot + endpoint, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: "Bearer " + token,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const raw = await response.text();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    payload = { message: raw.slice(0, 1000) };
  }
  if (!response.ok) {
    throw new Error(method + " " + endpoint + " failed (" + response.status + "): " + (payload.message ?? raw));
  }
  return payload;
}

async function collectFiles(directory, relativeDirectory = "") {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  const files = [];

  for (const entry of entries) {
    const relativePath = relativeDirectory ? path.posix.join(relativeDirectory, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (ignoredDirectories.has(entry.name)) continue;
      files.push(...await collectFiles(path.join(directory, entry.name), relativePath));
      continue;
    }
    if (!entry.isFile() || ignoredFiles.has(entry.name)) continue;

    const absolutePath = path.join(directory, entry.name);
    const metadata = await stat(absolutePath);
    if (metadata.size > 90 * 1024 * 1024) {
      throw new Error("Refusing to publish an oversized file: " + relativePath);
    }
    files.push({ absolutePath, relativePath, executable: (metadata.mode & 0o111) !== 0, size: metadata.size });
  }
  return files;
}

const files = await collectFiles(sourceRoot);
if (files.length === 0) throw new Error("No source files found in transport-tree-build");

const branchRef = await api("GET", "/repos/" + owner + "/" + repo + "/git/ref/heads/" + branch);
const headSha = branchRef.object.sha;
const headCommit = await api("GET", "/repos/" + owner + "/" + repo + "/git/commits/" + headSha);
const currentTree = await api("GET", "/repos/" + owner + "/" + repo + "/git/trees/" + headCommit.tree.sha + "?recursive=1");
if (currentTree.tree?.some((entry) => entry.path === "transport-tree-build/package.json")) {
  console.log("The source tree is already tracked in Git; no materialization is needed.");
  process.exit(0);
}
if (headSha !== expectedSha) {
  throw new Error("The main branch advanced before the source tree was materialized. Expected " + expectedSha + ", found " + headSha + ". Run the workflow again on the latest commit.");
}

const treeEntries = [];
let totalBytes = 0;
for (let offset = 0; offset < files.length; offset += 6) {
  const batch = files.slice(offset, offset + 6);
  const created = await Promise.all(batch.map(async (file) => {
    const bytes = await readFile(file.absolutePath);
    const blob = await api("POST", "/repos/" + owner + "/" + repo + "/git/blobs", {
      content: bytes.toString("base64"),
      encoding: "base64"
    });
    totalBytes += file.size;
    return {
      path: "transport-tree-build/" + file.relativePath,
      mode: file.executable ? "100755" : "100644",
      type: "blob",
      sha: blob.sha
    };
  }));
  treeEntries.push(...created);
}

const tree = await api("POST", "/repos/" + owner + "/" + repo + "/git/trees", {
  base_tree: headCommit.tree.sha,
  tree: treeEntries
});
const commit = await api("POST", "/repos/" + owner + "/" + repo + "/git/commits", {
  message: "chore(repo): materialize source tree for direct development",
  tree: tree.sha,
  parents: [headSha]
});
await api("PATCH", "/repos/" + owner + "/" + repo + "/git/refs/heads/" + branch, {
  sha: commit.sha,
  force: false
});

console.log("Materialized " + files.length + " files (" + totalBytes + " bytes) into transport-tree-build/.");
console.log("Created commit " + commit.sha + " on " + branch + ".");
