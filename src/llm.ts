import "dotenv/config";
import type { NewsItem } from "./research.js";

const endpoint = process.env.LLM_ENDPOINT;
const apiKey = process.env.LLM_API_KEY;
const endpointFallback = process.env.LLM_ENDPOINT_FALLBACK;
const apiKeyFallback = process.env.LLM_API_KEY_FALLBACK;
const getModel = () => process.env.LLM_MODEL ?? "Hermes";

// OpenCode Zen API (updated 2026 schema from skill opencode-headers):
export function generateOpenCodeSessionId(): string {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let rand = "";
  for (let i = 0; i < 14; i++) {
    rand += chars[Math.floor(Math.random() * chars.length)];
  }
  const hexTime = Date.now().toString(16).slice(-9);
  return `ses_${hexTime}ffe${rand}`.slice(0, 30);
}

function getValidOpenCodeSessionId(): string {
  const envId = process.env.OPENCODE_SESSION_ID;
  if (envId && envId.startsWith("ses_") && envId.includes("ffe") && envId.length === 30) {
    return envId;
  }
  return generateOpenCodeSessionId();
}

const OPENCODE_SESSION_ID = getValidOpenCodeSessionId();
const envUa = process.env.OPENCODE_USER_AGENT;
const OPENCODE_USER_AGENT = envUa && envUa.startsWith("opencode/") ? envUa : "opencode/1.18.21";

// Google Gemini OpenAI-compatible Direct Config (Official Google AI Studio)
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
const GEMINI_PRIMARY_MODEL = "gemini-3.1-flash-lite";
const GEMINI_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const googleApiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// rate-limit guard: 3.5 detik antar panggilan (aman di bawah 15 RPM Google AI Studio & vendor lain)
let lastCall = 0;
const MIN_INTERVAL_MS = 3500;
async function rateLimit() {
  const now = Date.now();
  const elapsed = now - lastCall;
  if (elapsed < MIN_INTERVAL_MS) {
    await sleep(MIN_INTERVAL_MS - elapsed);
  }
  lastCall = Date.now();
}

export interface LlmMessage { role: "system" | "user"; content: string }

export async function chat(messages: LlmMessage[], maxTokens = 2000, temperature = 0.7): Promise<string> {
  const MAX_RETRIES = 3;

  async function callApi(url: string, token: string, modelName = getModel()): Promise<string> {
    await rateLimit();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    // Hanya sertakan identitas OpenCode jika URL mengarah ke domain opencode.ai
    if (url.includes("opencode.ai")) {
      headers["User-Agent"] = OPENCODE_USER_AGENT;
      headers["x-opencode-client"] = "cli";
      headers["X-Session-Id"] = OPENCODE_SESSION_ID;
      headers["x-opencode-session"] = OPENCODE_SESSION_ID;
    }

    const res = await fetch(`${url}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: modelName, messages, max_tokens: maxTokens, temperature }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`LLM ${res.status}: ${body.slice(0, 300)}`);
    }
    const rawText = await res.text();
    let content = "";

    // Deteksi apakah response berupa SSE streaming chunks (data: {...})
    if (rawText.startsWith("data:") || rawText.includes("\ndata:")) {
      const lines = rawText.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:") || trimmed === "data: [DONE]") continue;
        try {
          const jsonStr = trimmed.replace(/^data:\s*/, "");
          const chunk = JSON.parse(jsonStr);
          const piece = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content ?? "";
          content += piece;
        } catch {}
      }
    } else {
      // Streaming leak: beberapa proxy menempelkan suffix SSE "data: [DONE]" tepat setelah "}"
      const cleaned = rawText.replace(/data:\s*\[DONE\]\s*$/, "").trim();
      try {
        const data = JSON.parse(cleaned) as { choices: { message: { content: string | null } }[] };
        content = data.choices?.[0]?.message?.content ?? "";
      } catch {}
    }

    if (!content) {
      if (modelName === "Hermes") {
        console.warn("[llm] model Hermes respons kosong, mencoba fallback ke kgw/kilo-auto/free...");
        return callApi(url, token, "kgw/kilo-auto/free");
      }
      throw new Error("LLM: kosong");
    }
    // Strip tag <think>...</think> atau <thought>...</thought> jika model memancarkan thinking tokens
    content = content.replace(/<(?:think|thought)>[\s\S]*?(?:<\/(?:think|thought)>|$)/gi, "").trim();
    return content;
  }

  async function withRetry(url: string, token: string, modelName = getModel()): Promise<string> {
    let lastErr: Error | undefined;
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      try {
        return await callApi(url, token, modelName);
      } catch (err) {
        lastErr = err as Error;
        if (attempt < MAX_RETRIES - 1) await sleep(1000 * 2 ** attempt);
      }
    }
    throw lastErr!;
  }

  // Jalur eksekusi berlapis (Multi-tier Resilient Fallback):
  // 1. Coba Primary endpoint (LLM_ENDPOINT) jika tersedia
  // 2. Jika gagal, coba LLM_ENDPOINT_FALLBACK jika tersedia
  // 3. Jika gagal atau jika LLM_ENDPOINT memicu 403 FreeTier, fallback langsung ke Google Gemini Direct

  let primaryErr: Error | undefined;
  if (endpoint && apiKey) {
    try {
      return await withRetry(endpoint, apiKey);
    } catch (err) {
      primaryErr = err as Error;
      console.warn(`[llm] primary endpoint gagal (${primaryErr.message})`);
    }
  }

  if (endpointFallback && apiKeyFallback) {
    try {
      console.log(`[llm] mencoba fallback endpoint: ${endpointFallback}`);
      return await withRetry(endpointFallback, apiKeyFallback);
    } catch (err) {
      console.warn(`[llm] fallback endpoint gagal: ${(err as Error).message}`);
    }
  }

  // Fallback 3: Google Gemini Direct Resmi (Google AI Studio)
  if (googleApiKey) {
    console.log(`[llm] mencoba fallback Google Gemini direct (${GEMINI_PRIMARY_MODEL})...`);
    try {
      return await withRetry(GEMINI_BASE_URL, googleApiKey, GEMINI_PRIMARY_MODEL);
    } catch (geminiErr) {
      console.warn(`[llm] Gemini primary gagal (${(geminiErr as Error).message}), mencoba backup model ${GEMINI_FALLBACK_MODEL}...`);
      return await withRetry(GEMINI_BASE_URL, googleApiKey, GEMINI_FALLBACK_MODEL);
    }
  }

  throw primaryErr ?? new Error("LLM_ENDPOINT dan GOOGLE_API_KEY tidak ditemukan");
}

/**
 * Validasi dan bersihkan output naskah dari LLM untuk mencegah kebocoran
 * proses berpikir (chain-of-thought/reasoning) dan durasi berlebih.
 */
export function cleanAndValidateScript(raw: string, fallbackTitle: string): { script: string; topicTitle: string } {
  let text = raw.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();

  // Cari posisi baris JUDUL: <judul>
  let topicTitle = fallbackTitle;
  let script = text;

  const titleMatch = text.match(/(?:^|\n)\s*JUDUL:\s*([^\n]+)/i);
  if (titleMatch) {
    topicTitle = titleMatch[1].trim().replace(/^["'*]+|["'*]+$/g, "");
    if (titleMatch.index! < text.length / 2) {
      const titleEndIndex = titleMatch.index! + titleMatch[0].length;
      script = text.slice(titleEndIndex).trim();
    } else {
      script = text.slice(0, titleMatch.index!).trim();
    }
  }

  // Bersihkan markdown fences jika ada
  script = script.replace(/^```[a-z]*\n?/i, "").replace(/\n?```$/i, "").trim();

  // Potong teks pengantar/obrolan pembuka sebelum bullet point pertama
  const firstBullet = script.search(/(?:^|\n)\s*[-•*]\s+/);
  if (firstBullet !== -1) {
    script = script.slice(firstBullet).trim();
  }

  // Deteksi klise pembuka generik
  const bannedOpeners = [
    /^(?:[-•*]\s*)?(?:Dunia (?:teknologi|kecerdasan buatan|AI)\b|Di era digital\b|Pernah(?:kah)?\s+(?:kamu|Anda)\b)/i,
  ];
  for (const regex of bannedOpeners) {
    if (regex.test(script)) {
      throw new Error(`LLM output menggunakan hook pembuka klise ("${regex.source}"). Script ditolak.`);
    }
  }

  // Deteksi sisa reasoning / monologue bahasa Inggris
  const reasoningIndicators = [
    /\bwe need to\b/i,
    /\blet's craft\b/i,
    /\bcount words\b/i,
    /\bcount:\s*\w+\d+/i,
    /\bstructure:\s*\n/i,
    /\bhook line\b/i,
    /\bfact \d+:/i,
  ];
  for (const regex of reasoningIndicators) {
    if (regex.test(script)) {
      throw new Error(`LLM output mengandung reasoning/monolog internal ("${regex.source}"). Script ditolak.`);
    }
  }

  // Validasi bahasa: naskah berita wajib menggunakan Bahasa Indonesia yang wajar
  const indonesianWords = ["yang", "dan", "di", "ini", "untuk", "dengan", "dari", "pada", "adalah", "ke"];
  const lower = script.toLowerCase();
  const matchedCount = indonesianWords.filter(w => new RegExp(`\\b${w}\\b`, "i").test(lower)).length;
  if (matchedCount < 3) {
    throw new Error(`LLM output terdeteksi bukan Bahasa Indonesia yang valid (hanya ditemukan ${matchedCount} kata penghubung). Script ditolak.`);
  }

  // Validasi panjang karakter (video 40-55s berkisar ~110-145 kata, normal 300-1700 char)
  if (script.length < 250) {
    throw new Error(`LLM output terlalu pendek (${script.length} char < 250 char). Script ditolak.`);
  }
  if (script.length > 1800) {
    throw new Error(`LLM output terlalu panjang (${script.length} char > 1800 char). Script ditolak.`);
  }

  return { script, topicTitle };
}

/**
 * Susun naskah dari daftar sumber berita.
 * prompt guidance: hook→isi→analisis/prediksi→peluang awam→CTA, durasi 40-55 detik (<58s YT Shorts), Bahasa Indonesia.
 */
export async function generateScript(items: NewsItem[]): Promise<{ script: string; topicTitle: string }> {
  const list = items.map((i, idx) => `${idx + 1}. [${i.publisher}] ${i.title}\n   ${i.url}`).join("\n");

  const system = `Kamu penulis berita AI Bahasa Indonesia untuk video pendek (40-55 detik saat dibacakan, ~110-145 kata, WAJIB di bawah 58 detik agar lolos YouTube Shorts).
Terdapat ${items.length} topik berita. KAMU WAJIB menyebut SEMUA ${items.length} topik dalam naskah — jangan buang satu pun. Tulis secara ringkas dan padat (1 kalimat tajam per topik) agar total durasi naskah pas 40-55 detik.
Struktur wajib:
1. Hook pembuka (1 kalimat tajam & spesifik fakta utama — DILARANG klise seperti "Dunia teknologi...", "Dunia kecerdasan buatan...", "Di era digital...", atau "Pernahkah...")
2. Ringkasan fakta — sebut SEMUA ${items.length} topik, tiap topik 1 kalimat padat dengan nama/publisher diikutkan
3. Analisis/prediksi ke depan (1 kalimat)
4. Peluang untuk orang awam (1 kalimat, konkret & actionable)
5. CTA penutup (1 kalimat singkat minta subscribe/ikuti)
Bila durasi terasa penuh, prioritaskan kerangka fakta tiap topik tetap ada (boleh ringkas), jangan dihilangkan.
Gunakan Bahasa Indonesia natural, gaya news presenter, tanpa kata "menurut sumber", tanpa markdown, tanpa emoji.
Tulis naskah dengan SETIAP bagian (hook, fakta per topik, analisis, peluang, CTA) pada baris baru, dimulai dengan tanda strip (-) atau bullet (•). Pastikan setiap bagian berada di baris terpisah.
PENTING: sebut tiap topik dengan label jelas (mis. "Di sisi lain, ..." / "Sementara itu, ...") supaya auditor bisa kenali tiap topik. Hanya gunakan fakta dari daftar sumber, jangan halusinasi.
DILARANG KERAS: Jangan menuliskan proses berpikir, analisis internal, coretan perhitungan kata, atau teks bahasa Inggris.
LANGSUNG mulai output pada baris pertama dengan format: JUDUL: <judul topik singkat <=8 kata>`;

  const user = `Daftar sumber berita hari ini:\n${list}\n\nLANGSUNG tulis naskahnya dimulai dengan JUDUL:.`;

  const MAX_ATTEMPTS = 3;
  let lastErr: Error | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const raw = await chat([{ role: "system", content: system }, { role: "user", content: user }], 2000);
      return cleanAndValidateScript(raw, items[0]?.title ?? "Berita AI hari ini");
    } catch (err) {
      lastErr = err as Error;
      console.warn(`[llm] generateScript percobaan ${attempt}/${MAX_ATTEMPTS} gagal: ${lastErr.message}`);
      if (attempt < MAX_ATTEMPTS) await sleep(1500 * attempt);
    }
  }
  throw lastErr!;
}

/** Generate caption + hashtag untuk posting */
export async function generateCaption(script: string): Promise<{ title: string; caption: string; hashtags: string }> {
  const system = `Buat material posting dari naskah berita AI ini.
Format:
TITLE: <judul YouTube, <=60 char>
CAPTION: <caption menarik 1-3 kalimat untuk IG/TikTok>
HASHTAGS: <10-12 hashtag dipisah spasi, termasuk #AI #Teknologi #BeritaAI dan yang relevan>
Dilarang menyertakan teks pengantar atau proses berpikir. Langsung format di atas.`;
  const raw = await chat([{ role: "system", content: system }, { role: "user", content: script }], 2000);
  const t = raw.match(/^TITLE:\s*(.+)/im);
  const c = raw.match(/^CAPTION:\s*(.+)/im);
  const h = raw.match(/^HASHTAGS:\s*(.+)/im);
  return {
    title: t?.[1]?.trim() ?? "Berita AI Hari Ini",
    caption: c?.[1]?.trim() ?? "",
    hashtags: h?.[1]?.trim() ?? "#AI #Teknologi #BeritaAI",
  };
}

/** Susun ulang naskah berdasarkan catatan revisi reviewer */
export async function generateScriptWithFeedback(
  items: NewsItem[],
  currentScript: string,
  feedback: string
): Promise<{ script: string; topicTitle: string }> {
  const list = items.map((i, idx) => `${idx + 1}. [${i.publisher}] ${i.title}\n   ${i.url}`).join("\n");
  const system = `Kamu penulis berita AI Bahasa Indonesia untuk video pendek (40-55 detik, ~110-145 kata, WAJIB di bawah 58 detik).
Kamu akan merevisi naskah yang sudah ada sesuai catatan reviewer.
Terdapat ${items.length} topik berita. PERTAHANKAN cakupan SEMUA ${items.length} topik — revisi boleh ubah gaya/wording, jangan buang topik.
Struktur tetap: hook → fakta (semua topik) → analisis → peluang awam → CTA.
Bahasa Indonesia natural, gaya news presenter, tanpa markdown, tanpa emoji, tanpa kata "menurut sumber".
ATURAN FORMAT WAJIB (SANGAT PENTING):
1. Setiap poin atau bagian (hook, fakta per topik, analisis, peluang awam, CTA) WAJIB berada di baris terpisah dan diawali dengan bullet (•) atau strip (-).
2. DILARANG menggabungkan beberapa berita ke dalam satu paragraf panjang. Maksimal 2 kalimat per bullet point agar subtitle muat di layar dan durasi jeda teratur.
3. Catatan revisi dari reviewer HARUS dipatuhi sepenuhnya.
DILARANG KERAS: Jangan menuliskan proses berpikir, analisis internal, coretan perhitungan kata, atau teks bahasa Inggris.
LANGSUNG mulai output pada baris pertama dengan format: JUDUL: <judul>`;

  const user = `Sumber:\n${list}\n\nNaskah lama:\n${currentScript}\n\nCatatan revisi dari reviewer:\n${feedback}\n\nLANGSUNG tulis naskah revisi dimulai dengan JUDUL:.`;

  const MAX_ATTEMPTS = 3;
  let lastErr: Error | undefined;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const raw = await chat([{ role: "system", content: system }, { role: "user", content: user }], 2000);
      return cleanAndValidateScript(raw, items[0]?.title ?? "Berita AI hari ini");
    } catch (err) {
      lastErr = err as Error;
      console.warn(`[llm] generateScriptWithFeedback percobaan ${attempt}/${MAX_ATTEMPTS} gagal: ${lastErr.message}`);
      if (attempt < MAX_ATTEMPTS) await sleep(1500 * attempt);
    }
  }
  throw lastErr!;
}