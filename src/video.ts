import { getContentWithSources, db } from "../src/db.js";
import { mkdirSync, copyFileSync, existsSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { chunkScript } from "./tts.js";
import { fetchBroll } from "./broll.js";
import { fetchOgImage } from "./research.js";
import "dotenv/config";

const COMPOSER = join(process.cwd(), "vendor-openmontage");

function preparePortraitImage(srcPath: string, outPath: string): string {
  try {
    const dimRaw = execFileSync("ffprobe", [
      "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", srcPath
    ]).toString().trim();
    const [w, h] = dimRaw.split("x").map(Number);
    if (w && h && w > h) {
      // 16:9 / landscape -> 1080x1920 contain-blur so nothing important is cropped off
      execFileSync("ffmpeg", [
        "-y", "-i", srcPath,
        "-filter_complex", "[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=28[bg];[0:v]scale=1040:-2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,format=yuv420p",
        "-frames:v", "1", outPath
      ], { stdio: "pipe" });
      return outPath;
    }
    execFileSync("ffmpeg", [
      "-y", "-i", srcPath,
      "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,format=yuv420p",
      "-frames:v", "1", outPath
    ], { stdio: "pipe" });
    return outPath;
  } catch {
    copyFileSync(srcPath, outPath);
    return outPath;
  }
}

/**
 * Render vertical shorts via OpenMontage remotion-composer.
 *  - Explainer (1080x1920 FHD) = vertical 9:16 untuk TikTok/Reels/Shorts
 * Props dibangun dari naskah → cuts visual (hero_title, image/video scene) + section_title overlays + WordCaption.
 */
export async function renderVideos(date: string): Promise<{ shorts: string; durationSec: number }> {
  const c = getContentWithSources(date);
  if (!c || !c.script_text) throw new Error("tidak ada konten/naskah");
  const outDir = join(process.cwd(), "content", date);
  mkdirSync(outDir, { recursive: true });

  const audioPath = join(outDir, "voiceover.mp3");
  if (!existsSync(audioPath)) throw new Error("voiceover.mp3 belum ada");

  // salin audio ke public composer (staticFile)
  const pub = join(COMPOSER, "public");
  mkdirSync(pub, { recursive: true });
  copyFileSync(audioPath, join(pub, "voiceover.mp3"));

  const dur = parseFloat(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audioPath]).toString().trim());
  if (!dur || isNaN(dur) || dur > 120 || dur < 20) {
    throw new Error(`[video] Durasi audio tidak valid untuk render: ${dur}s (batas aman 20-120s)`);
  }

  // 1. Re-download gambar sumber jika belum ada di disk (misal saat render di runner baru / revisi)
  const imgDir = join(process.cwd(), "content", c.date, "images");
  mkdirSync(imgDir, { recursive: true });
  await Promise.all(c.sources.map(async (s, i) => {
    const curPath = s.image_path;
    if (!curPath || !existsSync(curPath)) {
      if (s.url) {
        try {
          const downloaded = await fetchOgImage(s.url, join(imgDir, `src${i + 1}`));
          if (downloaded) {
            s.image_path = downloaded;
            db.prepare("UPDATE sources SET image_path = ? WHERE id = ?").run(downloaded, s.id);
          }
        } catch {}
      }
    }
  }));

  // timing chunk audio (dari TTS per-chunk) — sinkron cut↔narasi
  let chunkDurations: number[] = [];
  const timingFile = join(outDir, "chunk-durations.json");
  if (existsSync(timingFile)) {
    try { chunkDurations = JSON.parse(readFileSync(timingFile, "utf8")); } catch {}
  }

  // bangun props (naskah → cuts)
  const images = c.sources
    .map(s => s.image_path)
    .filter((p): p is string => !!p) // gambar yang berhasil didownload
    .map(p => p.replace(/\\/g, "/")); // path posix utk resolveAsset
  // label topik utk tiap text_card — dari publisher (pilih yang berisi, utama = non-generik)
  const titles = c.sources
    .filter(s => !!s.title)
    .map(s => s.publisher ?? s.title ?? "Berita AI");
  // b-roll: cari klip Pexels per topik (query = publisher + kata kunci dari judul)
  const brollFiles = await fetchBroll(c.sources.map(s => ({
    query: (s.publisher ?? s.title ?? "technology").split(" ").slice(0, 3).join(" ") + " technology",
    duration: chunkDurations[1] ?? 6, // durasi utk klip pertama ±
  })), outDir);
  const props = buildProps(c.topic_title ?? "Berita AI Hari Ini", c.script_text, dur, images, chunkDurations, titles, brollFiles.map(b => b.file));
  const propsPath = join(process.cwd(), "news-props.json");
  writeFileSync(propsPath, JSON.stringify(props));

  // render vertical 1080x1920 FHD + post-normalize audio -14 LUFS stereo
  const shorts = join(outDir, "shorts-916.mp4");
  const fps = 24;
  const totalFrames = Math.ceil(dur * fps);
  renderComposition("Explainer", shorts, propsPath, 1080, 1920, totalFrames, fps);

  const normShorts = join(outDir, "shorts-916-norm.mp4");
  execFileSync("ffmpeg", [
    "-y", "-i", shorts,
    "-c:v", "copy",
    "-af", "silenceremove=stop_periods=-1:stop_duration=0.6:stop_threshold=-45dB,loudnorm=I=-14:TP=-1.5:LRA=9",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k",
    normShorts,
  ], { stdio: "pipe" });
  renameSync(normShorts, shorts);

  db.prepare("UPDATE contents SET video_916_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(shorts, c.id);
  return { shorts, durationSec: dur };
}

function renderComposition(comp: string, outFile: string, propsPath: string, width: number, height: number, totalFrames?: number, fps: number = 24) {
  // panggil remotion CLI via node langsung (bukan npx/npx.cmd — .cmd shim gagal di spawnSync Windows)
  const cli = join(COMPOSER, "node_modules", "@remotion", "cli", "remotion-cli.js");
  // priority: REMOTION_BROWSER_EXECUTABLE (standard) → REMOTION_CHROMIUM_EXECUTABLE (legacy) → null (Remotion auto-download)
  const CHROME = process.env.REMOTION_BROWSER_EXECUTABLE || process.env.REMOTION_CHROMIUM_EXECUTABLE || "";
  const concurrency = Math.max(1, Math.min(2, cpus().length || 1));
  const glFlag = process.platform === "win32" ? "--gl=angle" : "--gl=swangle";
  const args = [cli, "render", "src/index.tsx", comp, outFile,
    `--props=${propsPath}`, "--codec=h264", `--width=${width}`, `--height=${height}`, `--fps=${fps}`, `--concurrency=${concurrency}`, "--quality=75", glFlag];
  if (totalFrames && totalFrames > 0) {
    args.push(`--frames=0-${totalFrames - 1}`);
  }
  if (CHROME) args.push(`--browser-executable=${CHROME}`);
  const r = spawnSync(process.execPath, args, {
    cwd: COMPOSER,
    timeout: 7200000,
    stdio: "inherit",
    env: CHROME ? { ...process.env, REMOTION_CHROMIUM_EXECUTABLE: CHROME } : process.env,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`render ${comp} gagal dengan exit code ${r.status}`);
  }
}

// naskah → cuts visual + section_title overlays + WordCaption utk Explainer
export function buildProps(title: string, script: string, dur: number, images: string[] = [], chunkDurations: number[] = [], titles: string[] = [], broll: string[] = []) {
  const pubDir = join(COMPOSER, "public");
  const publicImages: string[] = [];
  images.forEach((img, i) => {
    try {
      const name = `norm_img_${i + 1}.png`;
      preparePortraitImage(img, join(pubDir, name));
      publicImages.push(name);
    } catch {}
  });

  const CUTS: any[] = [];
  const OVERLAYS: any[] = [];
  const CAPTIONS: { word: string; startMs: number; endMs: number }[] = [];
  let t = 0;
  const addCut = (cut: any) => { CUTS.push(cut); t = cut.out_seconds; };

  const heroImg = publicImages[0];
  const heroDur = Math.min(2.2, dur * 0.15);

  addCut({
    id: "c1", type: "hero_title", text: title,
    heroSubtitle: "Ringkasan AI Harian", in_seconds: 0, out_seconds: heroDur,
    accentColor: "#22D3EE",
    backgroundColor: "#0A0F1A",
    textColor: "#FFFFFF",
    ...(heroImg ? { backgroundImage: heroImg, backgroundOverlay: 0.55 } : {}),
  });

  const chunks: string[] = chunkScript(script);
  const anims = ["ken-burns", "zoom-in", "pan-left", "pan-right"];
  const rawTotalDur = chunkDurations.reduce((a, b) => a + b, 0);
  const remainingWindow = Math.max(1, dur - heroDur - 1.2);
  const scaleFactor = rawTotalDur > 0 ? remainingWindow / rawTotalDur : 1;

  for (let i = 0; i < chunks.length; i++) {
    if (t >= dur - 0.8) break;
    const cutStart = t;
    const rawSeg = chunkDurations[i] ?? Math.max(3.0, remainingWindow / Math.max(1, chunks.length));
    const segDur = Math.min(dur - cutStart, rawSeg * scaleFactor);
    const outSec = parseFloat(Math.min(cutStart + segDur, dur).toFixed(2));
    if (outSec - cutStart < 0.2) continue;
    const imgIdx = publicImages.length > 0 ? (i % publicImages.length) : -1;
    const bgImg = imgIdx >= 0 ? publicImages[imgIdx] : undefined;

    let brollName: string | undefined;
    const bSrc = broll[i] ?? broll[Math.min(i, broll.length - 1)];
    if (bSrc) {
      try {
        const bName = `brollv${i + 1}.mp4`;
        copyFileSync(bSrc, join(pubDir, bName));
        brollName = bName;
      } catch {}
    }

    const topicLabel = i === 0 ? "Sorotan AI Hari Ini" : (titles[(i - 1) % Math.max(1, titles.length)] ?? `Topik ${i}`);
    const useVideoFirst = i % 2 === 1 && brollName;
    const visualSource = useVideoFirst ? brollName : (bgImg || brollName);

    if (visualSource) {
      addCut({
        id: `c${CUTS.length + 1}`,
        source: visualSource,
        animation: anims[i % anims.length],
        in_seconds: cutStart,
        out_seconds: outSec,
        backgroundColor: "#0F172A",
      });
    } else {
      addCut({
        id: `c${CUTS.length + 1}`,
        type: "hero_title",
        text: topicLabel,
        heroSubtitle: title,
        in_seconds: cutStart,
        out_seconds: outSec,
        accentColor: "#22D3EE",
        backgroundColor: "#0A0F1A",
        textColor: "#FFFFFF",
      });
    }

    OVERLAYS.push({
      type: "section_title",
      text: topicLabel.slice(0, 32),
      position: "top-left",
      accentColor: "#22D3EE",
      in_seconds: cutStart,
      out_seconds: parseFloat(Math.min(outSec, cutStart + 2.8).toFixed(2)),
    });

    // Generate clean WordCaption entries synced to audio chunk timing
    const words = chunks[i].split(/\s+/).filter(Boolean);
    const chunkMs = Math.max(200, Math.round((outSec - cutStart) * 1000));
    const totalChars = Math.max(1, words.reduce((a, w) => a + w.length, 0));
    let wCursorMs = Math.round(cutStart * 1000);
    words.forEach((w, wIdx) => {
      const wDurMs = wIdx === words.length - 1
        ? Math.max(80, Math.round(outSec * 1000) - wCursorMs)
        : Math.max(80, Math.round((w.length / totalChars) * chunkMs));
      CAPTIONS.push({ word: w, startMs: wCursorMs, endMs: wCursorMs + wDurMs });
      wCursorMs += wDurMs;
    });
  }

  const remainingTime = Math.max(0, dur - t);
  if (remainingTime > 0.6) {
    addCut({
      id: `c${CUTS.length + 1}`,
      type: "hero_title",
      text: "FastAINews",
      heroSubtitle: "Kabar Kecerdasan Buatan Setiap Hari",
      in_seconds: t,
      out_seconds: dur,
      accentColor: "#38BDF8",
      backgroundColor: "#0B0F19",
      textColor: "#FFFFFF",
      ...(heroImg ? { backgroundImage: heroImg, backgroundOverlay: 0.75 } : {}),
    });
  }

  if (CUTS.length > 0) {
    const last = CUTS[CUTS.length - 1];
    if (last.out_seconds > dur) last.out_seconds = dur;
  }

  return {
    theme: "flat-motion-graphics",
    cuts: CUTS,
    overlays: OVERLAYS,
    captions: CAPTIONS,
    audio: { narration: { src: "voiceover.mp3", volume: 1 } },
  };
}