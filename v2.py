import json
import mimetypes
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


APP_DIR = Path(__file__).resolve().parent
APPDATA = Path(os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA") or Path.home())
DATA_DIR = APPDATA / "MusicRatingStudio"
RATINGS_FILE = DATA_DIR / "ratings.json"
DOWNLOAD_DIR = Path.home() / "Music" / "Rating Music Downloads"
YTDLP_DIR = Path(os.environ.get("APPDATA") or Path.home()) / "YTDLP-Manager"
YTDLP_EXE = YTDLP_DIR / "yt-dlp.exe"
YTDLP_VERSION = YTDLP_DIR / "version.txt"
MAX_REQUEST_BYTES = 2 * 1024 * 1024
YOUTUBE_HOSTS = {"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"}
ALLOWED_AUDIO_EXTENSIONS = {".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".opus", ".webm"}
DOWNLOAD_JOBS = {}
DOWNLOAD_JOBS_LOCK = threading.Lock()
RATINGS_LOCK = threading.Lock()
MAX_PENDING_DOWNLOADS = 10
DOWNLOAD_QUEUE = queue.Queue(maxsize=MAX_PENDING_DOWNLOADS)
DOWNLOAD_WORKER_LOCK = threading.Lock()
DOWNLOAD_WORKER_STARTED = False
MAX_RETAINED_DOWNLOAD_JOBS = 100
DOWNLOAD_JOB_RETENTION_SECONDS = 3600
MAX_BATTLE_MATCHES = 2000


def _timestamp_value(value):
    if not isinstance(value, str) or not value:
        return 0
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except ValueError:
        return 0


def _normalize_battle_matches(matches):
    if not isinstance(matches, list):
        return []
    by_id = {}
    for match in matches:
        if not isinstance(match, dict):
            continue
        match_id = match.get("id")
        song_a = match.get("songA")
        song_b = match.get("songB")
        result = match.get("result")
        created_at = match.get("createdAt")
        if (
            not isinstance(match_id, str) or not match_id or len(match_id) > 100
            or not isinstance(song_a, str) or not song_a
            or not isinstance(song_b, str) or not song_b or song_a == song_b
            or not isinstance(result, str) or result not in {"a", "b", "draw"}
            or not isinstance(created_at, str) or not _timestamp_value(created_at)
        ):
            continue
        by_id[match_id] = {
            "id": match_id,
            "songA": song_a,
            "songB": song_b,
            "nameA": match.get("nameA", "")[:200] if isinstance(match.get("nameA"), str) else "",
            "nameB": match.get("nameB", "")[:200] if isinstance(match.get("nameB"), str) else "",
            "result": result,
            "createdAt": created_at
        }
    ordered = sorted(
        by_id.values(),
        key=lambda match: (_timestamp_value(match["createdAt"]), match["id"])
    )
    return ordered[-MAX_BATTLE_MATCHES:]


def merge_rating_stores(current, incoming):
    def unpack(value):
        if not isinstance(value, dict):
            raise ValueError("Format rating tidak valid.")
        if "schemaVersion" in value:
            if value.get("schemaVersion") != 2 or not isinstance(value.get("ratings"), dict):
                raise ValueError("Versi format rating tidak didukung.")
            battle_matches_cleared_at = value.get("battleMatchesClearedAt")
            if not isinstance(battle_matches_cleared_at, str):
                battle_matches_cleared_at = None
            return (
                value.get("clearedAt"),
                value["ratings"],
                _normalize_battle_matches(value.get("battleMatches")),
                battle_matches_cleared_at
            )
        return None, value, [], None

    (
        current_cleared_at,
        current_ratings,
        current_battle_matches,
        current_battle_matches_cleared_at
    ) = unpack(current)
    (
        incoming_cleared_at,
        incoming_ratings,
        incoming_battle_matches,
        incoming_battle_matches_cleared_at
    ) = unpack(incoming)
    cleared_at = (
        incoming_cleared_at
        if _timestamp_value(incoming_cleared_at) >= _timestamp_value(current_cleared_at)
        else current_cleared_at
    )
    battle_matches_cleared_at = (
        incoming_battle_matches_cleared_at
        if _timestamp_value(incoming_battle_matches_cleared_at) >=
        _timestamp_value(current_battle_matches_cleared_at)
        else current_battle_matches_cleared_at
    )
    result = {}
    metadata_keys = {"rated", "updatedAt", "scoreTimestamps", "deletedAt"}

    for song_id in set(current_ratings) | set(incoming_ratings):
        sources = [
            source for source in (current_ratings.get(song_id), incoming_ratings.get(song_id))
            if isinstance(source, dict)
        ]
        record = {"rated": False, "scoreTimestamps": {}}
        fields = {}
        updated_at = None
        deleted_at = None
        for source in sources:
            source_updated_at = source.get("updatedAt")
            if _timestamp_value(source_updated_at) > _timestamp_value(updated_at):
                updated_at = source_updated_at
            source_deleted_at = source.get("deletedAt")
            if _timestamp_value(source_deleted_at) > _timestamp_value(deleted_at):
                deleted_at = source_deleted_at
            record["rated"] = record["rated"] or source.get("rated") is True
            timestamps = source.get("scoreTimestamps")
            if not isinstance(timestamps, dict):
                timestamps = {}
            for field, value in source.items():
                if field in metadata_keys:
                    continue
                field_timestamp = timestamps.get(field) or source_updated_at
                current_timestamp = record["scoreTimestamps"].get(field)
                if field not in fields or _timestamp_value(field_timestamp) >= _timestamp_value(current_timestamp):
                    fields[field] = value
                    record["scoreTimestamps"][field] = field_timestamp
            if "rated" not in source and any(field not in metadata_keys for field in source):
                record["rated"] = True

        record.update(fields)
        record["updatedAt"] = updated_at
        if deleted_at:
            record["deletedAt"] = deleted_at
        if cleared_at and _timestamp_value(record["updatedAt"]) <= _timestamp_value(cleared_at):
            continue
        if fields or record["rated"] or deleted_at:
            result[song_id] = record

    return {
        "schemaVersion": 2,
        "clearedAt": cleared_at,
        "ratings": result,
        "battleMatchesClearedAt": battle_matches_cleared_at,
        "battleMatches": [
            match for match in _normalize_battle_matches(
                current_battle_matches + incoming_battle_matches
            )
            if _timestamp_value(match["createdAt"]) >
            _timestamp_value(battle_matches_cleared_at)
        ]
    }


def update_download_job(job_id, **changes):
    with DOWNLOAD_JOBS_LOCK:
        job = DOWNLOAD_JOBS.get(job_id)
        if job:
            job.update(changes)
            if changes.get("status") in {"completed", "failed"}:
                job["finishedAt"] = time.time()


def _cleanup_download_jobs(now):
    terminal = [
        (job_id, job)
        for job_id, job in DOWNLOAD_JOBS.items()
        if job.get("status") in {"completed", "failed"}
    ]
    for job_id, job in terminal:
        if now - job.get("finishedAt", now) >= DOWNLOAD_JOB_RETENTION_SECONDS:
            DOWNLOAD_JOBS.pop(job_id, None)

    terminal = [
        (job_id, job)
        for job_id, job in DOWNLOAD_JOBS.items()
        if job.get("status") in {"completed", "failed"}
    ]
    excess = len(DOWNLOAD_JOBS) - MAX_RETAINED_DOWNLOAD_JOBS
    for job_id, _ in sorted(terminal, key=lambda entry: entry[1].get("finishedAt", now))[:max(0, excess)]:
        DOWNLOAD_JOBS.pop(job_id, None)


def enqueue_download_job(executable, url, playlist_items):
    now = time.time()
    with DOWNLOAD_JOBS_LOCK:
        _cleanup_download_jobs(now)
        pending = sum(
            job.get("status") in {"queued", "running"}
            for job in DOWNLOAD_JOBS.values()
        )
        if pending >= MAX_PENDING_DOWNLOADS:
            return None
        job_id = uuid.uuid4().hex
        DOWNLOAD_JOBS[job_id] = {
            "jobId": job_id,
            "status": "queued",
            "progress": 0,
            "currentPercent": 0,
            "message": "Menunggu unduhan...",
            "files": [],
        }

    try:
        DOWNLOAD_QUEUE.put_nowait((job_id, executable, url, playlist_items))
    except queue.Full:
        with DOWNLOAD_JOBS_LOCK:
            DOWNLOAD_JOBS.pop(job_id, None)
        return None
    return job_id


def _download_worker():
    while True:
        job = DOWNLOAD_QUEUE.get()
        if job is None:
            DOWNLOAD_QUEUE.task_done()
            return
        try:
            run_download_job(*job)
        finally:
            DOWNLOAD_QUEUE.task_done()


def start_download_worker():
    global DOWNLOAD_WORKER_STARTED
    with DOWNLOAD_WORKER_LOCK:
        if DOWNLOAD_WORKER_STARTED:
            return
        threading.Thread(
            target=_download_worker,
            name="music-download-worker",
            daemon=True
        ).start()
        DOWNLOAD_WORKER_STARTED = True


def is_youtube_playlist_url(value):
    if not is_youtube_url(value):
        return False
    parsed = urllib.parse.urlparse(value)
    return bool(urllib.parse.parse_qs(parsed.query).get("list"))


def run_download_job(job_id, executable, url, playlist_items):
    command = [
        executable, "--newline", "--progress", "--no-colors", "--no-warnings",
        "--progress-template", "download:__PROGRESS__%(progress._percent_str)s",
        "--print", "before_dl:__TRACK__%(playlist_index)s",
        "-x", "--audio-format", "mp3", "--audio-quality", "0",
        "--add-metadata", "-o",
        str(DOWNLOAD_DIR / "%(title)s [%(id)s].%(ext)s"),
    ]
    if playlist_items:
        command.extend(["--yes-playlist", "--playlist-items", ",".join(map(str, playlist_items))])
    else:
        command.append("--no-playlist")
    command.append(url)

    output_lines = []
    filenames = []
    process = None
    try:
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        update_download_job(job_id, status="running", message="Menyiapkan unduhan...")
        process = subprocess.Popen(
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
        lines = queue.Queue()

        def read_output():
            try:
                for line in process.stdout:
                    lines.put(line)
            finally:
                lines.put(None)

        threading.Thread(target=read_output, daemon=True).start()
        deadline = time.monotonic() + 1800
        playlist_position = None
        percent_pattern = re.compile(r"__PROGRESS__.*?([0-9]+(?:\.[0-9]+)?)%")
        fallback_pattern = re.compile(r"\[download\]\s+([0-9]+(?:\.[0-9]+)?)%")

        while True:
            if time.monotonic() >= deadline:
                process.kill()
                process.wait()
                raise subprocess.TimeoutExpired(command, 1800)
            try:
                line = lines.get(timeout=1)
            except queue.Empty:
                if process.poll() is not None:
                    continue
                continue
            if line is None:
                break

            line = line.strip()
            if line:
                output_lines.append(line)
                if len(output_lines) > 40:
                    del output_lines[0]

            track_match = re.search(r"__TRACK__(\d+)", line)
            if track_match:
                playlist_index = int(track_match.group(1))
                if playlist_items and playlist_index in playlist_items:
                    playlist_position = playlist_items.index(playlist_index)

            destination_match = re.search(r"\[ExtractAudio\] Destination: (.+)", line)
            if destination_match:
                filenames.append(Path(destination_match.group(1)).name)

            progress_match = percent_pattern.search(line) or fallback_pattern.search(line)
            if progress_match:
                item_percent = min(100.0, max(0.0, float(progress_match.group(1))))
                if playlist_items:
                    if playlist_position is None:
                        overall = item_percent / len(playlist_items)
                    else:
                        overall = (playlist_position + item_percent / 100) * 100 / len(playlist_items)
                    message = "Lagu %d dari %d" % (
                        (playlist_position + 1) if playlist_position is not None else 1,
                        len(playlist_items),
                    )
                else:
                    overall = item_percent
                    message = "Mengunduh musik"
                update_download_job(
                    job_id,
                    progress=round(overall, 1),
                    message=message,
                    currentPercent=round(item_percent, 1),
                )

        return_code = process.wait()
        if return_code:
            detail = "\n".join(output_lines).strip() or "yt-dlp gagal memproses tautan."
            update_download_job(job_id, status="failed", error=detail[-1800:])
            return

        update_download_job(
            job_id,
            status="completed",
            progress=100,
            message="Unduhan selesai.",
            files=filenames,
        )
    except subprocess.TimeoutExpired:
        update_download_job(job_id, status="failed", error="Unduhan melewati batas waktu 30 menit.")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        update_download_job(job_id, status="failed", error="Gagal menjalankan yt-dlp: " + str(error))
    finally:
        if process and process.stdout:
            process.stdout.close()


def find_ytdlp():
    return str(YTDLP_EXE) if YTDLP_EXE.is_file() else shutil.which("yt-dlp")


def clear_downloaded_audio_files():
    with DOWNLOAD_JOBS_LOCK:
        active_jobs = [
            job for job in DOWNLOAD_JOBS.values()
            if job.get("status") in {"queued", "running"}
        ]
        if active_jobs:
            return {
                "deletedCount": 0,
                "failedCount": 0,
                "failedFiles": [],
                "activeJobs": len(active_jobs)
            }

        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        deleted_count = 0
        failed_files = []
        for item in DOWNLOAD_DIR.iterdir():
            if not item.is_file() or item.suffix.lower() not in ALLOWED_AUDIO_EXTENSIONS:
                continue
            try:
                item.unlink()
                deleted_count += 1
            except OSError as error:
                failed_files.append({"name": item.name, "error": str(error)})
        return {
            "deletedCount": deleted_count,
            "failedCount": len(failed_files),
            "failedFiles": failed_files,
            "activeJobs": 0
        }


def json_response(handler, status, payload):
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.send_header("Cache-Control", "no-store")
    handler.end_headers()
    handler.wfile.write(body)


def is_youtube_url(value):
    if not isinstance(value, str):
        return False
    try:
        parsed = urllib.parse.urlparse(value)
        return parsed.scheme == "https" and (parsed.hostname or "").lower() in YOUTUBE_HOSTS
    except ValueError:
        return False


class MusicRatingHandler(BaseHTTPRequestHandler):
    server_version = "MusicRatingStudio/1.0"

    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args))

    def is_same_origin_request(self):
        origin = urllib.parse.urlparse(self.headers.get("Origin", ""))
        return (
            origin.scheme in {"http", "https"}
            and origin.netloc.lower() == self.headers.get("Host", "").lower()
        )

    def read_json(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError as error:
            raise ValueError("Ukuran permintaan tidak valid.") from error
        if length < 0 or length > MAX_REQUEST_BYTES:
            raise ValueError("Ukuran permintaan terlalu besar.")
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ValueError("Isi JSON tidak valid.") from error

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/ratings":
            try:
                DATA_DIR.mkdir(parents=True, exist_ok=True)
                with RATINGS_LOCK:
                    ratings = json.loads(RATINGS_FILE.read_text(encoding="utf-8")) if RATINGS_FILE.exists() else {}
                if not isinstance(ratings, dict):
                    raise ValueError("Format file rating tidak valid.")
                json_response(self, 200, {"ratings": ratings})
            except (OSError, json.JSONDecodeError, ValueError) as error:
                json_response(self, 500, {"error": "Gagal membaca rating lokal: " + str(error)})
            return

        if path == "/api/status":
            json_response(self, 200, {
                "ytDlpAvailable": find_ytdlp() is not None,
                "ffmpegAvailable": shutil.which("ffmpeg") is not None,
            })
            return

        if path.startswith("/api/download/"):
            job_id = path.rsplit("/", 1)[-1]
            with DOWNLOAD_JOBS_LOCK:
                _cleanup_download_jobs(time.time())
            with DOWNLOAD_JOBS_LOCK:
                job = DOWNLOAD_JOBS.get(job_id)
                snapshot = dict(job) if job else None
            if snapshot is None:
                json_response(self, 404, {"error": "Tugas unduhan tidak ditemukan."})
            else:
                json_response(self, 200, snapshot)
            return

        if path == "/api/downloads":
            try:
                DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
                files = [
                    {"name": item.name, "url": "/music/" + urllib.parse.quote(item.name)}
                    for item in sorted(DOWNLOAD_DIR.iterdir(), key=lambda entry: entry.name.lower())
                    if item.is_file() and item.suffix.lower() in ALLOWED_AUDIO_EXTENSIONS
                ]
                json_response(self, 200, {"files": files})
            except OSError as error:
                json_response(self, 500, {"error": "Gagal membaca folder musik: " + str(error)})
            return

        if path.startswith("/music/"):
            self.serve_download(path, download=urllib.parse.parse_qs(
                urllib.parse.urlparse(self.path).query
            ).get("download") == ["1"])
            return

        files = {
            "/": ("Rating.html", "text/html; charset=utf-8"),
            "/Rating.html": ("Rating.html", "text/html; charset=utf-8"),
            "/styles.css": ("styles.css", "text/css; charset=utf-8"),
            "/app.js": ("app.js", "text/javascript; charset=utf-8"),
            "/rating-data.mjs": ("rating-data.mjs", "text/javascript; charset=utf-8"),
            "/soundtouch-player.js": ("soundtouch-player.js", "text/javascript; charset=utf-8"),
            "/soundtouch-processor.js": ("soundtouch-processor.js", "text/javascript; charset=utf-8"),
        }
        entry = files.get(path)
        if not entry:
            self.send_error(404, "File tidak ditemukan.")
            return
        file_path = APP_DIR / entry[0]
        try:
            content = file_path.read_bytes()
        except OSError:
            self.send_error(404, "File aplikasi tidak ditemukan.")
            return
        self.send_response(200)
        self.send_header("Content-Type", entry[1])
        self.send_header("Content-Length", str(len(content)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(content)

    def serve_download(self, path, download=False):
        name = urllib.parse.unquote(path.removeprefix("/music/"))
        if not name or Path(name).name != name:
            self.send_error(400, "Nama file tidak valid.")
            return
        target = DOWNLOAD_DIR / name
        if target.suffix.lower() not in ALLOWED_AUDIO_EXTENSIONS or not target.is_file():
            self.send_error(404, "File musik tidak ditemukan.")
            return
        headers_sent = False
        try:
            with target.open("rb") as stream:
                size = target.stat().st_size
                start = 0
                end = size - 1
                status = 200
                range_header = self.headers.get("Range")
                if range_header:
                    match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
                    if not match or (not match.group(1) and not match.group(2)):
                        match = None
                    if match:
                        if match.group(1):
                            start = int(match.group(1))
                            end = int(match.group(2)) if match.group(2) else size - 1
                        else:
                            suffix_length = int(match.group(2))
                            start = max(0, size - suffix_length)
                            end = size - 1
                        if size and start < size and start <= end:
                            end = min(end, size - 1)
                            status = 206
                        else:
                            match = None
                    if not match:
                        self.send_response(416)
                        self.send_header("Content-Range", "bytes */%d" % size)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return

                content_length = end - start + 1 if size else 0
                content_type = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(content_length))
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("X-Content-Type-Options", "nosniff")
                if download:
                    self.send_header(
                        "Content-Disposition",
                        "attachment; filename*=UTF-8''" + urllib.parse.quote(target.name, safe=""),
                    )
                if status == 206:
                    self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
                self.end_headers()
                headers_sent = True

                stream.seek(start)
                remaining = content_length
                while remaining:
                    chunk = stream.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            return
        except OSError:
            if not headers_sent:
                self.send_error(500, "Gagal membaca file musik.")

    def do_POST(self):
        path = urllib.parse.urlparse(self.path).path
        if path == "/api/ratings":
            self.save_ratings()
        elif path == "/api/downloads/clear":
            if not self.is_same_origin_request():
                json_response(self, 403, {"error": "Permintaan penghapusan harus berasal dari aplikasi ini."})
            else:
                self.clear_downloads()
        elif path == "/api/playlist":
            self.list_playlist()
        elif path == "/api/download":
            self.download_audio()
        elif path == "/api/engine/update":
            self.update_engine()
        else:
            self.send_error(404, "Endpoint tidak ditemukan.")

    def clear_downloads(self):
        try:
            result = clear_downloaded_audio_files()
        except OSError as error:
            json_response(self, 500, {
                "error": "Gagal menghapus file unduhan: " + str(error),
                "deletedCount": 0
            })
            return
        if result["activeJobs"]:
            json_response(self, 409, {
                "error": "Tunggu hingga semua unduhan selesai sebelum mengosongkan permanen.",
                **result
            })
        elif result["failedCount"]:
            json_response(self, 500, {
                "error": "Sebagian file unduhan gagal dihapus.",
                **result
            })
        else:
            json_response(self, 200, result)

    def save_ratings(self):
        try:
            incoming = self.read_json()
            if not isinstance(incoming, dict):
                raise ValueError("Data rating harus berupa objek.")
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            with RATINGS_LOCK:
                current = (
                    json.loads(RATINGS_FILE.read_text(encoding="utf-8"))
                    if RATINGS_FILE.exists()
                    else {"schemaVersion": 2, "clearedAt": None, "ratings": {}}
                )
                merged = merge_rating_stores(current, incoming)
                temporary = RATINGS_FILE.with_suffix(".tmp")
                temporary.write_text(
                    json.dumps(merged, ensure_ascii=False, indent=2),
                    encoding="utf-8"
                )
                temporary.replace(RATINGS_FILE)
            json_response(self, 200, {"saved": True, "ratings": merged})
        except ValueError as error:
            json_response(self, 400, {"error": str(error)})
        except OSError as error:
            json_response(self, 500, {"error": "Gagal menyimpan rating lokal: " + str(error)})

    def list_playlist(self):
        try:
            data = self.read_json()
            url = data.get("url") if isinstance(data, dict) else None
            if not is_youtube_playlist_url(url):
                raise ValueError("URL harus berupa tautan playlist YouTube yang valid.")
            executable = find_ytdlp()
            if not executable:
                json_response(self, 503, {"error": "yt-dlp belum terpasang. Klik tombol Pasang / perbarui yt-dlp terlebih dahulu."})
                return

            result = subprocess.run(
                [
                    executable, "--flat-playlist", "--dump-single-json",
                    "--skip-download", "--no-warnings", url,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=120,
                check=False,
            )
            if result.returncode:
                detail = (result.stderr or result.stdout or "yt-dlp gagal membaca playlist.").strip()
                json_response(self, 502, {"error": detail[-1800:]})
                return
            try:
                playlist = json.loads(result.stdout)
            except json.JSONDecodeError as error:
                json_response(self, 502, {"error": "yt-dlp mengembalikan data playlist yang tidak valid: " + str(error)})
                return
            if not isinstance(playlist, dict):
                raise ValueError("Format data playlist dari yt-dlp tidak valid.")
            entries = playlist.get("entries") or []
            tracks = []
            for position, entry in enumerate(entries, start=1):
                if not isinstance(entry, dict) or not entry.get("id"):
                    continue
                try:
                    index = int(entry.get("playlist_index") or position)
                except (TypeError, ValueError):
                    index = position
                tracks.append({
                    "index": index,
                    "videoId": str(entry["id"]),
                    "title": entry.get("title") or str(entry["id"]),
                    "artist": entry.get("artist") or entry.get("creator") or entry.get("uploader") or entry.get("channel") or "",
                })
            if not tracks:
                raise ValueError("Playlist tidak berisi lagu yang dapat diunduh.")
            json_response(self, 200, {"title": playlist.get("title") or "Playlist YouTube", "tracks": tracks})
        except ValueError as error:
            json_response(self, 400, {"error": str(error)})
        except subprocess.TimeoutExpired:
            json_response(self, 504, {"error": "Gagal membaca playlist dalam batas waktu 2 menit."})
        except (OSError, json.JSONDecodeError) as error:
            json_response(self, 502, {"error": "Gagal membaca playlist: " + str(error)})

    def download_audio(self):
        try:
            data = self.read_json()
            url = data.get("url") if isinstance(data, dict) else None
            if not is_youtube_url(url):
                raise ValueError("URL harus berupa tautan HTTPS YouTube yang valid.")
            executable = find_ytdlp()
            if not executable:
                json_response(self, 503, {"error": "yt-dlp belum terpasang. Klik tombol Pasang / perbarui yt-dlp terlebih dahulu."})
                return
            playlist_items = None
            if "playlistItems" in data:
                if not is_youtube_playlist_url(url):
                    raise ValueError("Lagu terpilih hanya dapat diunduh dari tautan playlist.")
                playlist_items = data["playlistItems"]
                if (
                    not isinstance(playlist_items, list)
                    or not playlist_items
                    or len(playlist_items) > 1000
                    or any(type(index) is not int or index < 1 or index > 1_000_000 for index in playlist_items)
                    or len(set(playlist_items)) != len(playlist_items)
                ):
                    raise ValueError("Pilihan lagu playlist tidak valid (maksimal 1.000 lagu per unduhan).")

            DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
            job_id = enqueue_download_job(executable, url, playlist_items or [])
            if job_id is None:
                json_response(self, 429, {
                    "error": "Antrean unduhan penuh. Tunggu hingga tugas lain selesai."
                })
                return
            json_response(self, 202, {"jobId": job_id})
        except ValueError as error:
            json_response(self, 400, {"error": str(error)})
        except OSError as error:
            json_response(self, 500, {"error": "Gagal menyiapkan unduhan: " + str(error)})

    def update_engine(self):
        temporary = None
        try:
            api_request = urllib.request.Request(
                "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest",
                headers={"User-Agent": "MusicRatingStudio"},
            )
            with urllib.request.urlopen(api_request, timeout=20) as response:
                release = json.loads(response.read().decode("utf-8"))
            version = release.get("tag_name")
            asset = next((item for item in release.get("assets", []) if item.get("name") == "yt-dlp.exe"), None)
            if not version or not asset or not asset.get("browser_download_url", "").startswith("https://github.com/yt-dlp/yt-dlp/releases/"):
                raise ValueError("Rilis yt-dlp terbaru tidak memiliki file Windows yang valid.")

            YTDLP_DIR.mkdir(parents=True, exist_ok=True)
            handle, temp_name = tempfile.mkstemp(prefix="yt-dlp-", suffix=".tmp", dir=YTDLP_DIR)
            temporary = Path(temp_name)
            with os.fdopen(handle, "wb") as output:
                request = urllib.request.Request(asset["browser_download_url"], headers={"User-Agent": "MusicRatingStudio"})
                with urllib.request.urlopen(request, timeout=60) as response:
                    shutil.copyfileobj(response, output)
            temporary.replace(YTDLP_EXE)
            YTDLP_VERSION.write_text(version, encoding="utf-8")
            json_response(self, 200, {"version": version})
        except (OSError, urllib.error.URLError, json.JSONDecodeError, ValueError) as error:
            json_response(self, 502, {"error": "Gagal memasang atau memperbarui yt-dlp: " + str(error)})
        finally:
            if temporary and temporary.exists():
                temporary.unlink()


def main():
    host = os.environ.get("MUSIC_RATING_HOST", "127.0.0.1")
    port = int(os.environ.get("MUSIC_RATING_PORT", "8000"))
    DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
    start_download_worker()
    server = ThreadingHTTPServer((host, port), MusicRatingHandler)
    print("Music Rating Studio berjalan di http://%s:%s" % (host, port))
    print("Tekan Ctrl+C untuk menghentikan server.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer dihentikan.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
