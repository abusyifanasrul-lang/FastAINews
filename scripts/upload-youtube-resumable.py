import os
import sys
import json
import time
import sqlite3
import requests
from dotenv import load_dotenv

load_dotenv()

date = "2026-11-06"
video_path = os.path.abspath(f"content/long/{date}/FastAINews-Long-{date}.mp4")
thumb_path = os.path.abspath(f"content/long/{date}/images/01_campus_fog.jpg")

if not os.path.exists(video_path):
    print(f"Error: Video {video_path} tidak ditemukan!")
    sys.exit(1)

file_size = os.path.getsize(video_path)
print(f"Video file: {video_path} ({file_size / (1024*1024):.2f} MB)")

chapters = [
    (0, "Intro: Kedaulatan Data & Ilusi Kontrol"),
    (56, "Airbnb: Runtuhnya Dominasi Agen Perjalanan Konvensional"),
    (112, "Wired: Masuknya Sponsor Terselubung ke Dalam Chatbot"),
    (166, "OpenAI: Retaknya Tembok Kerahasiaan Pusat Data"),
    (220, "MIT: Krisis Jaringan Listrik Texas & Batas Fisik Komputasi"),
    (274, "OpenAI GPT-6 Cyber: Pedang Bermata Dua Senjata Otomatis"),
    (328, "AI PACs: Gelontoran Uang Politik & Perang Pengaruh di Kongres AS"),
    (381, "The Verge: Gemini for Home & Invasi AI ke Ruang Tamu Privat"),
    (433, "Sintesis Industri: Dari Inovasi Digital Menuju Kekuasaan Fisik"),
    (486, "Rekomendasi Aksi Nyata, Pertanyaan Komentar & Penutup")
]

def format_time(sec):
    m = sec // 60
    s = sec % 60
    return f"{m}:{s:02d}"

chapter_lines = "\n".join([f"{format_time(s)} {t}" for s, t in chapters])

title = "Kedaulatan Fisik dan Ilusi Kontrol AI dalam 72 Jam Terakhir | FastAI News"
description = f"""Kedaulatan Fisik dan Ilusi Kontrol AI dalam 72 Jam Terakhir

Analisis mendalam 72 jam perkembangan industri kecerdasan buatan: dari rencana Airbnb merebut rantai nilai pariwisata via agen otonom 2027, investigasi Wired atas berakhirnya era chatbot steril dari sponsor komersial, manuver defensif OpenAI melonggarkan NDA mega-proyek pusat data, krisis listrik Texas dari laporan MIT Tech Review, kebocoran model senjata siber ofensif-defensif GPT-6 Cyber, pertarungan jutaan dolar lobi politik AI PACs di Kongres AS, hingga invasi sensor multimodal Gemini for Home ke ruang privat keluarga via AT&T.

⏱ Chapters:
{chapter_lines}

Sumber & Liputan Berita:
- TechCrunch AI: Airbnb AI Travel Agent Launch 2027
- Wired AI: Commercial Ads Penetration in Chatbots
- The Verge: OpenAI Drops Data Center Project NDAs
- MIT Technology Review: Texas AI Boom & Energy Grid Challenges
- The Decoder: OpenAI GPT-6 Cyber Dual-Capability Architecture
- TechCrunch AI: AI PACs Political Spending in Congress
- The Verge: Google Gemini for Home Plugs into AT&T Security

#FastAINews #ArtificialIntelligence #OpenAI #GPT6 #CyberSecurity #TechNews #MachineLearning #MIT #Airbnb #TechIntel"""

def get_google_access_token():
    url = "https://oauth2.googleapis.com/token"
    data = {
        "refresh_token": os.getenv("YT_REFRESH_TOKEN"),
        "client_id": os.getenv("GOOGLE_CLIENT_ID"),
        "client_secret": os.getenv("GOOGLE_CLIENT_SECRET"),
        "grant_type": "refresh_token"
    }
    r = requests.post(url, data=data, timeout=30)
    res = r.json()
    if "access_token" not in res:
        raise Exception(f"Gagal refresh Google token: {res}")
    return res["access_token"]

def main():
    print("[1/5] Mendapatkan access token Google...")
    access_token = get_google_access_token()
    print("Token berhasil didapatkan.")

    meta = {
        "snippet": {
            "title": title[:100],
            "description": description[:4900],
            "tags": ["AI", "Teknologi", "Berita", "Artificial Intelligence", "FastAI News", "OpenAI", "Machine Learning", "GPT-6", "Intel"],
            "categoryId": "28"
        },
        "status": {
            "privacyStatus": "public",
            "selfDeclaredMadeForKids": False
        }
    }

    url_session_cache = f"content/long/{date}/upload_session_url.txt"
    upload_url = None

    if os.path.exists(url_session_cache):
        with open(url_session_cache, "r", encoding="utf-8") as f:
            upload_url = f.read().strip()
        print(f"Menemukan sesi upload resumable tersimpan: {upload_url[:60]}...")

    if not upload_url:
        print("[2/5] Menginisialisasi Resumable Upload Session ke YouTube API...")
        init_headers = {
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json; charset=UTF-8",
            "X-Upload-Content-Type": "video/mp4",
            "X-Upload-Content-Length": str(file_size)
        }
        init_res = requests.post(
            "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
            headers=init_headers,
            json=meta,
            timeout=30
        )
        if init_res.status_code != 200:
            raise Exception(f"Gagal inisialisasi upload: {init_res.status_code} {init_res.text}")
        
        upload_url = init_res.headers.get("Location")
        if not upload_url:
            raise Exception("Tidak ada header Location pada response inisialisasi.")
        
        with open(url_session_cache, "w", encoding="utf-8") as f:
            f.write(upload_url)
        print(f"Session URL dibuat dan disimpan: {upload_url[:60]}...")

    # Cek byte terakhir yang sudah terupload di YouTube
    print("[3/5] Memeriksa status range byte YouTube...")
    check_headers = {
        "Content-Range": f"bytes */{file_size}"
    }
    check_res = requests.put(upload_url, headers=check_headers, timeout=30)

    start_byte = 0
    if check_res.status_code == 308:
        rng = check_res.headers.get("Range")
        if rng:
            # Format "bytes=0-12345"
            start_byte = int(rng.split("-")[1]) + 1
            print(f"Melanjutkan upload dari byte: {start_byte} ({start_byte / (1024*1024):.2f} MB)...")
    elif check_res.status_code in (200, 201):
        # Sudah selesai terunggah sebelumnya!
        yt_data = check_res.json()
        yt_id = yt_data.get("id")
        print(f"Video ternyata sudah terunggah sempurna sebelumnya! Video ID: {yt_id}")
        finalize(yt_id, access_token)
        return

    # Mulai upload chunk
    print(f"[4/5] Mengunggah file (total {file_size / (1024*1024):.2f} MB)...")
    chunk_size = 4 * 1024 * 1024 # 4MB chunk
    current_byte = start_byte

    with open(video_path, "rb") as vf:
        vf.seek(current_byte)
        while current_byte < file_size:
            chunk = vf.read(chunk_size)
            if not chunk:
                break
            
            chunk_len = len(chunk)
            end_byte = current_byte + chunk_len - 1
            content_range = f"bytes {current_byte}-{end_byte}/{file_size}"

            headers = {
                "Content-Type": "video/mp4",
                "Content-Length": str(chunk_len),
                "Content-Range": content_range
            }

            for attempt in range(1, 4):
                try:
                    put_res = requests.put(upload_url, headers=headers, data=chunk, timeout=90)
                    if put_res.status_code == 308:
                        current_byte = end_byte + 1
                        pct = (current_byte / file_size) * 100
                        print(f"Progres: {pct:.1f}% ({current_byte / (1024*1024):.1f}/{file_size / (1024*1024):.1f} MB)", flush=True)
                        break
                    elif put_res.status_code in (200, 201):
                        yt_data = put_res.json()
                        yt_id = yt_data.get("id")
                        print(f"\n🎉 Video BERHASIL terunggah ke YouTube! Video ID: {yt_id}", flush=True)
                        if os.path.exists(url_session_cache):
                            os.remove(url_session_cache)
                        finalize(yt_id, access_token)
                        return
                    else:
                        print(f"Percobaan {attempt}: Status {put_res.status_code} - {put_res.text[:200]}")
                        time.sleep(2 * attempt)
                except Exception as ex:
                    print(f"Percobaan {attempt} network error: {ex}")
                    time.sleep(3 * attempt)
            else:
                raise Exception(f"Gagal mengunggah chunk di offset {current_byte} setelah 3 percobaan.")

def finalize(yt_id, access_token):
    print(f"[5/5] Melakukan finalisasi publikasi (Thumbnail, DB, Telegram)...")
    # 1. Set Custom Thumbnail
    if os.path.exists(thumb_path):
        try:
            print("Mengunggah custom thumbnail...")
            with open(thumb_path, "rb") as tf:
                thumb_data = tf.read()
            t_url = f"https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId={yt_id}"
            t_headers = {
                "Authorization": f"Bearer {access_token}",
                "Content-Type": "image/jpeg"
            }
            t_res = requests.post(t_url, headers=t_headers, data=thumb_data, timeout=30)
            if t_res.status_code in (200, 201):
                print("Custom thumbnail berhasil diset!")
            else:
                print(f"Set thumbnail status: {t_res.status_code} - {t_res.text[:200]}")
        except Exception as e:
            print(f"Gagal set thumbnail: {e}")

    # 2. Update DB
    db_path = "content/ainews.db"
    try:
        conn = sqlite3.connect(db_path)
        cur = conn.cursor()
        cur.execute(
            "UPDATE long_contents SET youtube_id=?, duration_sec=?, status='PUBLISHED', updated_at=CURRENT_TIMESTAMP WHERE date=?",
            (yt_id, 541, date)
        )
        conn.commit()
        conn.close()
        print(f"Database {db_path} berhasil diperbarui (status=PUBLISHED, yt_id={yt_id})!")
    except Exception as e:
        print(f"Gagal update database: {e}")

    # 3. Kirim Telegram
    bot_token = os.getenv("BOT_TOKEN")
    chat_id = os.getenv("OWNER_CHAT_ID")
    if bot_token and chat_id:
        try:
            msg = (
                f"🎉 *Video Long-Form FastAINews 2026-11-06 BERHASIL TERBIT DI YOUTUBE!*\n\n"
                f"📌 *{title}*\n"
                f"⏱ Durasi: 9.0 menit (541s)\n"
                f"🎬 Hook Kinetik Unik 2026-11-06 + 10 Segmen Narasi Studio KikiVoice + Elevated Subtitle Ribbon (160px)\n\n"
                f"🔗 Tonton Sekarang di YouTube:\nhttps://youtu.be/{yt_id}"
            )
            tg_url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
            requests.post(tg_url, json={"chat_id": chat_id, "text": msg, "parse_mode": "Markdown"}, timeout=20)
            print("Notifikasi Telegram berhasil dikirim ke Owner!")
        except Exception as e:
            print(f"Gagal kirim Telegram: {e}")

    print("\n=======================================================")
    print(f"SELESAI 100%! URL Video: https://youtu.be/{yt_id}")
    print("=======================================================")

if __name__ == "__main__":
    main()
