import { execFileSync } from "node:child_process";
import { mkdirSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const modules = [
  {
    name: "10_roadmap_clip.mp4",
    template: "2026-11-06-roadmap.html",
    folder: "tmp-hf-roadmap",
  },
];

const baseOut = "C:/Users/K4G3/FastAINews/content/long/2026-11-06";
const tplDir = "C:/Users/K4G3/FastAINews/templates/long-modules";

for (const m of modules) {
  const outPath = join(baseOut, m.name);

  console.log(`\n========================================`);
  console.log(`[batch-hf] Merender ${m.name} (14 detik) via HyperFrames...`);
  console.log(`Template: ${m.template}`);
  console.log(`========================================`);

  const workDir = join("C:/Users/K4G3/FastAINews", m.folder);
  mkdirSync(workDir, { recursive: true });
  copyFileSync(join(tplDir, m.template), join(workDir, "index.html"));

  execFileSync(
    "npx",
    ["hyperframes", "render", m.folder, "-o", outPath, "--quality", "looks"],
    { stdio: "inherit", shell: true, cwd: "C:/Users/K4G3/FastAINews" }
  );

  console.log(`[batch-hf] Selesai render: ${outPath}`);
}

console.log("\n🎉 Seluruh klip HyperFrames baru 2026-11-06 selesai dirender!");
