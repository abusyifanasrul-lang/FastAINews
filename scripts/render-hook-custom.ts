import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync } from "node:fs";
import { join } from "node:path";

const hookFolder = "tmp-hf-hook-20261106";
const workDir = join("C:/Users/K4G3/FastAINews", hookFolder);
mkdirSync(workDir, { recursive: true });

copyFileSync(
  "C:/Users/K4G3/FastAINews/templates/long-hook/2026-11-06-hook.html",
  join(workDir, "index.html")
);

const outPath = "C:/Users/K4G3/FastAINews/content/long/2026-11-06/hook_opener.mp4";

console.log("[render-hook-custom] Merender Hook Opener Unik 2026-11-06 via HyperFrames...");

execFileSync(
  "npx",
  ["hyperframes", "render", hookFolder, "-o", outPath, "--quality", "looks"],
  { stdio: "inherit", shell: true, cwd: "C:/Users/K4G3/FastAINews" }
);

console.log(`🎉 Hook Opener Unik berhasil dirender: ${outPath}`);
