import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = await mkdtemp(path.join(tmpdir(), "sdlc-global-install-"));
const packDir = path.join(tempRoot, "pack");
const prefixDir = path.join(tempRoot, "prefix");
const smokeDir = path.join(tempRoot, "smoke");

try {
  await mkdir(packDir, { recursive: true });
  await mkdir(smokeDir, { recursive: true });

  const packResult = await execa("npm", ["pack", "--pack-destination", packDir], {
    cwd: repoRoot
  });
  const tarballName = packResult.stdout.trim().split(/\r?\n/).at(-1);
  if (!tarballName) {
    throw new Error("npm pack did not report a tarball name.");
  }

  const tarballPath = path.join(packDir, tarballName);
  await execa("npm", ["install", "--global", "--prefix", prefixDir, tarballPath]);

  const binName = process.platform === "win32" ? "sdlc.cmd" : "sdlc";
  const sdlcBin = path.join(prefixDir, "bin", binName);

  const help = await execa(sdlcBin, ["--help"]);
  const helpOutput = `${help.stdout}\n${help.stderr}`;
  if (!helpOutput.includes("Usage: sdlc")) {
    throw new Error(`Installed sdlc binary did not print help output.\nstdout=${help.stdout}\nstderr=${help.stderr}`);
  }

  await execa(sdlcBin, ["epic", "create", "Global Install Smoke"], {
    cwd: smokeDir
  });
  const list = await execa(sdlcBin, ["epic", "list"], {
    cwd: smokeDir
  });
  const parsed = JSON.parse(list.stdout);
  if (!Array.isArray(parsed) || parsed[0]?.title !== "Global Install Smoke Requirements") {
    throw new Error(`Installed sdlc binary failed smoke test: ${list.stdout}`);
  }

  console.log(`global install smoke passed with ${tarballName}`);
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}
