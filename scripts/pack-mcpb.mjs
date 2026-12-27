#!/usr/bin/env node
// Packs the bridge as ippytv-bridge.mcpb (a Claude Desktop extension, MCP Bundle) and writes the
// file's SHA-256 into server.json for the MCP Registry. Run with `npm run pack:mcpb`.
//
// The bundle is staged in a temporary folder with only the built bridge and its production
// dependencies, so the developer's own node_modules (TypeScript, vitest, mcpb) never ship.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "ippytv-bridge.mcpb");
const mcpbCli = join(root, "node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
const readJson = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (result.status !== 0) {
    throw new Error(`\`${command} ${args.join(" ")}\` failed${result.error ? `: ${result.error.message}` : ""}.`);
  }
}

// 1. One version everywhere: a release is published under it and can never be published again.
const pkg = readJson("package.json");
const manifest = readJson("manifest.json");
const server = readJson("server.json");
const bridgeVersion = /BRIDGE_VERSION = "([^"]+)"/.exec(readFileSync(join(root, "src", "appLink.ts"), "utf8"))?.[1];
const versions = {
  "package.json": pkg.version,
  "manifest.json": manifest.version,
  "server.json": server.version,
  "src/appLink.ts BRIDGE_VERSION": bridgeVersion,
};
if (new Set(Object.values(versions)).size !== 1) {
  console.error("The versions differ; set the same version in all four places:");
  for (const [file, version] of Object.entries(versions)) console.error(`  ${file}: ${version}`);
  process.exit(1);
}
const version = pkg.version;
const expectedUrl = `https://github.com/Tobiasmidskards/ippytv-bridge/releases/download/v${version}/ippytv-bridge.mcpb`;
if (server.packages?.[0]?.identifier !== expectedUrl) {
  console.error(`server.json's packages[0].identifier must be ${expectedUrl}`);
  process.exit(1);
}

// 2. A clean build, so no file from an older build ends up in the bundle.
rmSync(join(root, "dist"), { recursive: true, force: true });
run("npm", ["run", "build"], root);

// 3. Stage the bundle's content.
const stage = mkdtempSync(join(tmpdir(), "ippytv-bridge-mcpb-"));
try {
  for (const file of ["manifest.json", "icon.png", "package.json", "package-lock.json", "README.md", "PROTOCOL.md", "LICENSE"]) {
    cpSync(join(root, file), join(stage, file));
  }
  cpSync(join(root, "dist"), join(stage, "dist"), { recursive: true, filter: (source) => !source.endsWith(".map") });

  // 4. Exactly the lockfile's production dependencies. --ignore-scripts skips `prepare`, which
  // would need TypeScript to build what is already built.
  run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], stage);

  // 5. Validate and pack.
  run(process.execPath, [mcpbCli, "validate", join(stage, "manifest.json")], root);
  rmSync(output, { force: true });
  run(process.execPath, [mcpbCli, "pack", stage, output], root);
} finally {
  rmSync(stage, { recursive: true, force: true });
}

// 6. The Registry entry points clients at this exact file; they check the hash before installing.
const sha256 = createHash("sha256").update(readFileSync(output)).digest("hex");
const serverText = readFileSync(join(root, "server.json"), "utf8");
const updated = serverText.replace(/("fileSha256":\s*")[0-9a-f]*(")/, `$1${sha256}$2`);
if (!updated.includes(sha256)) throw new Error("server.json has no packages[0].fileSha256 to update.");
writeFileSync(join(root, "server.json"), updated);

console.log(`
Packed ${relative(process.cwd(), output) || output}
SHA-256 ${sha256} (written to server.json)

Release v${version}:
  1. gh release create v${version} ippytv-bridge.mcpb --repo Tobiasmidskards/ippytv-bridge
     (upload exactly this file; packing again changes the hash)
  2. Commit server.json with the new fileSha256.
  3. mcp-publisher login dns --domain hrmis.dk   (see README, "Releasing")
  4. mcp-publisher publish
`);
