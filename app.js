import { createSoundTouchProcessor } from "./soundtouch-player.js";
import {
    calculateBattleStandings,
    getWeightedScore,
    mergeRatingSnapshots,
    normalizeRatingSnapshot,
    parseRatingCsv,
    RATING_SCHEMA_VERSION
} from "./rating-data.mjs";

const criteria = [
    { name: "Melodi & harmoni", weight: 20 },
    { name: "Ritme & tempo", weight: 15 },
    { name: "Desain suara", weight: 15 },
    { name: "Mixing & mastering", weight: 15 },
    { name: "Aransemen", weight: 15 },
    { name: "Dampak emosional", weight: 10 },
    { name: "Orisinalitas", weight: 10 }
];

const audioExtensions = /\.(mp3|wav|ogg|flac|m4a|aac|opus|webm)$/i;
const audio = document.getElementById("audioPlayer");
if ("preservesPitch" in audio) audio.preservesPitch = true;
if ("webkitPreservesPitch" in audio) audio.webkitPreservesPitch = true;
if ("mozPreservesPitch" in audio) audio.mozPreservesPitch = true;
const youtubePlayer = document.getElementById("youtubePlayer");
const mediaControls = document.getElementById("mediaControls");
const seekBar = document.getElementById("seekBar");
const playbackSpeed = document.getElementById("playbackSpeed");
let songs = [];
let currentIndex = -1;
let songSearchQuery = "";
let ratings = {};
let ratingsClearedAt = null;
let battleMatches = [];
let battleMatchesClearedAt = null;
let battleActive = false;
let battleCurrentPair = null;
let ratingUndoStack = [];
let removedSongIds = new Set();
let songSortOrder = "added";
let saveTimer;
let saveQueue = Promise.resolve();
let serverAvailable = null;
let hostedStatic = false;
let youtubeApiLoading = false;
let youtubePlayerApi = null;
let youtubePlayerReady = false;
let youtubeFallbackVideoId = null;
let pendingYoutubeSong = null;
let pendingYoutubePlay = false;
let pendingYoutubeNavigation = 0;
let downloadPlaylistTracks = [];
let downloadPlaylistUrl = "";
let seekInteraction = false;
let currentPlaybackRate = 1;
let audioDspProcessor = null;
let audioDspSetupPromise = null;
let pendingSeekTarget = null;
let pendingSeekExpiresAt = 0;

const serverHelp = "Jalankan `python v2.py`, lalu buka http://127.0.0.1:8000.";
const criterionNames = criteria.map(item => item.name);

function getRatingSnapshot() {
    return {
        schemaVersion: RATING_SCHEMA_VERSION,
        clearedAt: ratingsClearedAt,
        ratings,
        battleMatchesClearedAt,
        battleMatches
    };
}

function applyRatingSnapshot(snapshot) {
    const normalized = normalizeRatingSnapshot(snapshot, criterionNames);
    ratings = normalized.ratings;
    ratingsClearedAt = normalized.clearedAt;
    battleMatchesClearedAt = normalized.battleMatchesClearedAt;
    battleMatches = normalized.battleMatches;
}

function setSaveStatus(message, isError = false) {
    const status = document.getElementById("saveStatus");
    status.textContent = message;
    status.classList.toggle("error", isError);
    const fallback = document.getElementById("youtubeFallback");
    if (
        !fallback.hidden &&
        message !== document.getElementById("youtubeFallbackMessage").textContent
    ) {
        mediaControls.hidden = false;
        updateProgress();
    }
}

async function readJsonResponse(response) {
    const text = await response.text();
    if (!text.trim()) {
        throw new Error("Server memberi respons kosong (HTTP " + response.status + "). " + serverHelp);
    }
    try {
        return JSON.parse(text);
    } catch (error) {
        throw new Error("Respons server bukan JSON yang valid (HTTP " + response.status + "). " + serverHelp);
    }
}

function getBrowserRatings() {
    const stored = localStorage.getItem("musicRatings");
    return normalizeRatingSnapshot(stored ? JSON.parse(stored) : {}, criterionNames);
}

function getScore(songId) {
    return getWeightedScore(ratings[songId], criteria);
}

function getGrade(score) {
    if (score >= 9) return "Sangat baik";
    if (score >= 8) return "Baik sekali";
    if (score >= 7) return "Baik";
    if (score >= 6) return "Cukup";
    return "Perlu ditingkatkan";
}

function scheduleSave() {
    try {
        localStorage.setItem("musicRatings", JSON.stringify(getRatingSnapshot()));
    } catch (error) {
        console.error("Gagal menyimpan cadangan rating di browser:", error);
    }
    setSaveStatus("Menyimpan...");
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveRatings, 300);
}

function saveRatings() {
    const snapshot = getRatingSnapshot();
    const serializedSnapshot = JSON.stringify(snapshot);
    let browserSaved = false;
    try {
        localStorage.setItem("musicRatings", serializedSnapshot);
        browserSaved = true;
    } catch (error) {
        console.error("Gagal menyimpan rating di browser:", error);
    }

    if (hostedStatic) {
        setSaveStatus(browserSaved
            ? "Tersimpan di browser ini"
            : "Gagal menyimpan rating di browser.", !browserSaved);
        return Promise.resolve();
    }

    if (serverAvailable === false) {
        setSaveStatus(browserSaved
            ? "Tersimpan di browser saja. Untuk server lokal: " + serverHelp
            : "Penyimpanan browser gagal dan server tidak terhubung. " + serverHelp, true);
        return Promise.resolve();
    }

    saveQueue = saveQueue.catch(() => {}).then(async () => {
        try {
            const latestResponse = await fetch("/api/ratings");
            const latestResult = await readJsonResponse(latestResponse);
            if (!latestResponse.ok) {
                throw new Error(latestResult.error || "Gagal membaca rating dari server.");
            }
            const merged = mergeRatingSnapshots(
                latestResult.ratings,
                snapshot,
                criterionNames
            );
            applyRatingSnapshot(merged);
            const mergedText = JSON.stringify(merged);
            try {
                localStorage.setItem("musicRatings", mergedText);
                browserSaved = true;
            } catch (error) {
                browserSaved = false;
                console.error("Gagal menyimpan cadangan rating di browser:", error);
            }
            const response = await fetch("/api/ratings", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: mergedText
            });
            const result = await readJsonResponse(response);
            if (!response.ok) throw new Error(result.error || "Gagal menyimpan rating.");
            applyRatingSnapshot(mergeRatingSnapshots(
                result.ratings || merged,
                getRatingSnapshot(),
                criterionNames
            ));
            try {
                localStorage.setItem("musicRatings", JSON.stringify(getRatingSnapshot()));
                browserSaved = true;
            } catch (error) {
                browserSaved = false;
                console.error("Gagal menyimpan cadangan rating di browser:", error);
            }
            serverAvailable = true;
            setSaveStatus(browserSaved
                ? "Tersimpan di komputer"
                : "Tersimpan di komputer; cadangan browser gagal", !browserSaved);
        } catch (error) {
            serverAvailable = false;
            console.error(error);
            setSaveStatus(browserSaved
                ? "Tersimpan di browser saja. Server lokal tidak tersedia: " + error.message
                : "Gagal menyimpan rating: " + error.message, true);
        }
    }).catch(error => {
        console.error(error);
        setSaveStatus("Gagal menyimpan: " + error.message, true);
    });
    return saveQueue;
}

async function loadRatings() {
    let browserSnapshot = normalizeRatingSnapshot({}, criterionNames);
    let browserStorageError = null;
    let mergedSnapshot = null;
    try {
        browserSnapshot = getBrowserRatings();
    } catch (error) {
        browserStorageError = error;
        console.error("Gagal membaca cadangan rating di browser:", error);
    }

    if (hostedStatic) {
        applyRatingSnapshot(browserSnapshot);
        setSaveStatus(browserStorageError
            ? "Gagal membaca rating di browser: " + browserStorageError.message
            : "Tersimpan di browser ini", Boolean(browserStorageError));
        renderSongList();
        renderRatings();
        updateResult();
        updateStatistics();
        renderBattlePanel();
        return;
    }

    try {
        const response = await fetch("/api/ratings");
        const result = await readJsonResponse(response);
        if (!response.ok) throw new Error(result.error || "Gagal membaca rating.");
        const serverSnapshot = normalizeRatingSnapshot(result.ratings, criterionNames);
        const merged = mergeRatingSnapshots(serverSnapshot, browserSnapshot, criterionNames);
        mergedSnapshot = merged;
        applyRatingSnapshot(merged);
        serverAvailable = true;
        try {
            localStorage.setItem("musicRatings", JSON.stringify(merged));
        } catch (error) {
            console.error("Gagal membuat cadangan rating di browser:", error);
        }
        const saveResult = await fetch("/api/ratings", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(merged)
        });
        const savePayload = await readJsonResponse(saveResult);
        if (!saveResult.ok) {
            throw new Error(savePayload.error || "Gagal menyimpan hasil penggabungan rating.");
        }
        applyRatingSnapshot(mergeRatingSnapshots(
            savePayload.ratings || merged,
            getRatingSnapshot(),
            criterionNames
        ));
        try {
            localStorage.setItem("musicRatings", JSON.stringify(getRatingSnapshot()));
        } catch (error) {
            console.error("Gagal memperbarui cadangan rating di browser:", error);
        }
        setSaveStatus("Rating browser dan komputer telah digabungkan");
    } catch (error) {
        console.error(error);
        serverAvailable = false;
        applyRatingSnapshot(mergedSnapshot || browserSnapshot);
        const serverError = error instanceof TypeError
            ? "Server Python tidak tersambung."
            : "Gagal membaca penyimpanan lokal: " + error.message;
        if (browserStorageError) {
            setSaveStatus(serverError + " Penyimpanan browser juga gagal: " +
                browserStorageError.message + " " + serverHelp, true);
        } else {
            setSaveStatus(serverError + " Rating hanya disimpan di browser. " + serverHelp, true);
        }
    }
    renderSongList();
    renderRatings();
    updateResult();
    updateStatistics();
    renderBattlePanel();
}

function parseYouTubeUrl(value) {
    try {
        const parsed = new URL(value.trim());
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        if (!["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host)) return null;

        let videoId = parsed.searchParams.get("v");
        let playlistId = parsed.searchParams.get("list");
        if (host === "youtu.be") videoId = parsed.pathname.split("/")[1];
        if (parsed.pathname.startsWith("/shorts/") || parsed.pathname.startsWith("/embed/")) {
            videoId = parsed.pathname.split("/")[2];
        }
        if (!videoId && parsed.pathname === "/playlist") playlistId = parsed.searchParams.get("list");
        if (videoId && !/^[\w-]{11}$/.test(videoId)) return null;
        if (playlistId && !/^[\w-]+$/.test(playlistId)) return null;
        if (!videoId && !playlistId) return null;
        return { videoId, playlistId };
    } catch (error) {
        return null;
    }
}

async function previewYouTube() {
    const parsed = parseYouTubeUrl(document.getElementById("youtubeUrl").value);
    if (!parsed) {
        setSaveStatus("Masukkan tautan YouTube yang valid.", true);
        return;
    }

    const sourceUrl = document.getElementById("youtubeUrl").value.trim();
    if (parsed.playlistId) {
        if (hostedStatic) {
            setSaveStatus("Preview playlist memerlukan server Python lokal. Gunakan tautan video satuan.", true);
            return;
        }
        const button = document.getElementById("previewButton");
        button.disabled = true;
        button.textContent = "Memuat playlist...";
        setSaveStatus("Membaca daftar lagu playlist...");
        try {
            const playlist = await fetchYouTubePlaylist(sourceUrl);
            const addedCount = addPlaylistTracksToCollection(parsed, sourceUrl, playlist);
            setSaveStatus(addedCount
                ? addedCount + " lagu ditambahkan dari playlist ke koleksi."
                : "Semua lagu playlist sudah ada di koleksi.");
        } catch (error) {
            setSaveStatus(error instanceof TypeError
                ? "Tidak dapat menghubungi server Python. " + serverHelp
                : error.message, true);
        } finally {
            button.disabled = false;
            button.textContent = "Preview";
        }
        return;
    }

    const id = "youtube:" + parsed.videoId;
    if (removedSongIds.delete(id)) persistRemovedSongIds();
    migrateYoutubeRatingKeys(parsed.videoId);
    let song = songs.find(item => item.id === id);
    if (!song) {
        song = {
            id,
            name: "YouTube • " + parsed.videoId,
            kind: "youtube",
            videoId: parsed.videoId,
            sourceUrl
        };
        songs.push(song);
    }
    selectSong(songs.indexOf(song));
    ensureYouTubeApi();
}

function migrateYoutubeRatingKeys(videoId) {
    const canonicalId = "youtube:" + videoId;
    const legacyIds = Object.keys(ratings).filter(id =>
        id.startsWith("youtube:playlist:") && id.endsWith(":" + videoId)
    );
    if (!legacyIds.length) return;

    const migrated = { [canonicalId]: ratings[canonicalId] || {} };
    for (const id of legacyIds) migrated[id] = ratings[id];
    const merged = mergeRatingSnapshots(
        { schemaVersion: RATING_SCHEMA_VERSION, ratings: migrated },
        {},
        criterionNames
    );
    ratings[canonicalId] = merged.ratings[canonicalId];
    for (const id of legacyIds) delete ratings[id];
    scheduleSave();
}

function addPlaylistTracksToCollection(parsed, sourceUrl, playlist) {
    if (!playlist || !Array.isArray(playlist.tracks) || !playlist.tracks.length) {
        throw new Error("Playlist tidak berisi lagu yang dapat ditambahkan.");
    }

    const host = new URL(sourceUrl).hostname.toLowerCase() === "music.youtube.com"
        ? "music.youtube.com"
        : "www.youtube.com";
    let firstSong = null;
    let preferredSong = null;
    let addedCount = 0;

    playlist.tracks.forEach(track => {
        if (!track || typeof track.videoId !== "string" || !/^[\w-]{11}$/.test(track.videoId)) return;
        const title = typeof track.title === "string" ? track.title.trim() : "";
        const artist = typeof track.artist === "string" ? track.artist.trim() : "";
        const id = "youtube:" + track.videoId;
        if (removedSongIds.delete(id)) persistRemovedSongIds();
        migrateYoutubeRatingKeys(track.videoId);
        let song = songs.find(item => item.id === id);
        if (!song) {
            song = {
                id,
                name: title || "YouTube • " + track.videoId,
                kind: "youtube",
                videoId: track.videoId,
                artist,
                sourceUrl: "https://" + host + "/watch?v=" + encodeURIComponent(track.videoId)
            };
            songs.push(song);
            addedCount++;
        } else {
            if (title) song.name = title;
            if (artist) song.artist = artist;
        }
        if (!firstSong) firstSong = song;
        if (track.videoId === parsed.videoId) preferredSong = song;
    });

    if (!firstSong) throw new Error("Tidak ada lagu playlist yang valid untuk ditambahkan.");
    renderSongList();
    updateStatistics();
    renderBattlePanel();
    selectSong(songs.indexOf(preferredSong || firstSong));
    return addedCount;
}

function loadFiles(fileList) {
    const files = Array.from(fileList).filter(file => audioExtensions.test(file.name));
    if (!files.length) {
        setSaveStatus("Tidak ada file audio yang dipilih.", true);
        return;
    }

    let restoredRemovedSong = false;
    for (const file of files) {
        const id = ["file", file.name, file.size, file.lastModified].join(":");
        if (removedSongIds.delete(id)) restoredRemovedSong = true;
        if (songs.some(song => song.id === id)) continue;
        songs.push({
            id,
            name: file.name,
            kind: "audio",
            url: URL.createObjectURL(file)
        });
    }
    if (restoredRemovedSong) persistRemovedSongIds();
    renderSongList();
    updateStatistics();
    renderBattlePanel();
    if (currentIndex < 0) selectSong(songs.findIndex(song => song.kind === "audio"));
}

async function refreshDownloads() {
    if (hostedStatic) return;

    try {
        const response = await fetch("/api/downloads");
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "Gagal membaca musik yang diunduh.");
        if (!Array.isArray(result.files)) {
            throw new Error("Respons daftar unduhan tidak valid.");
        }
        const availableDownloadIds = new Set(result.files.map(item => "download:" + item.name));
        for (let index = songs.length - 1; index >= 0; index--) {
            if (
                songs[index].kind === "audio" &&
                songs[index].id.startsWith("download:") &&
                !availableDownloadIds.has(songs[index].id)
            ) {
                removeSong(index);
            }
        }
        for (const item of result.files) {
            const id = "download:" + item.name;
            if (!removedSongIds.has(id) && !songs.some(song => song.id === id)) {
                songs.push({ id, name: item.name, kind: "audio", url: item.url });
            }
        }
        renderSongList();
        updateStatistics();
        renderBattlePanel();
    } catch (error) {
        console.error(error);
    }
}

function selectSong(index, autoplay = false) {
    const song = songs[index];
    if (!song) return;
    currentIndex = index;
    audio.pause();
    audio.removeAttribute("src");
    clearYouTubeFallback();
    document.getElementById("playButton").disabled = false;
    mediaControls.hidden = false;
    seekInteraction = false;
    pendingSeekTarget = null;

    if (song.kind === "youtube") {
        youtubePlayer.hidden = false;
        pendingYoutubeSong = song;
        pendingYoutubePlay = autoplay;
        ensureYouTubeApi();
        cueYouTubeSong(song, autoplay);
    } else {
        pendingYoutubeSong = null;
        pendingYoutubePlay = false;
        pendingYoutubeNavigation = 0;
        if (youtubePlayerReady) youtubePlayerApi.pauseVideo();
        youtubePlayer.hidden = true;
        audio.src = song.url;
        audio.load();
        applyLocalPlaybackRate(currentPlaybackRate);
        updatePlaybackSpeedOptions(null);
        if (autoplay) {
            playLocalAudio();
        }
    }

    updatePlayButton(false);
    document.getElementById("nowPlaying").textContent = song.name;
    renderSongList();
    renderRatings();
    updateResult();
}

function ensureYouTubeApi() {
    if (window.YT && window.YT.Player) {
        onYouTubeApiReady();
        return;
    }
    if (youtubeApiLoading) return;

    youtubeApiLoading = true;
    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.onerror = () => {
        youtubeApiLoading = false;
        setSaveStatus("Gagal memuat YouTube Player API. Periksa koneksi internet.", true);
    };
    document.head.appendChild(script);
}

function onYouTubeApiReady() {
    youtubeApiLoading = false;
    if (youtubePlayerApi || !pendingYoutubeSong) return;

    const initialSong = pendingYoutubeSong;
    const playerVars = {
        playsinline: 1,
        rel: 0,
        controls: 0,
        cc_load_policy: 0,
        iv_load_policy: 3
    };
    if (window.location.origin && window.location.origin !== "null") {
        playerVars.origin = window.location.origin;
    }
    if (initialSong.playlistId) {
        playerVars.listType = "playlist";
        playerVars.list = initialSong.playlistId;
    }
    const options = {
        width: "100%",
        height: "100%",
        playerVars,
        events: {
            onReady: () => {
                youtubePlayerReady = true;
                disableYouTubeCaptions();
                maximizeYouTubeVolume();
                if (
                    pendingYoutubeSong &&
                    pendingYoutubeSong.id === initialSong.id &&
                    initialSong.videoId &&
                    initialSong.playlistId
                ) {
                    if (pendingYoutubePlay) youtubePlayerApi.playVideo();
                    pendingYoutubePlay = false;
                } else if (pendingYoutubeSong) {
                    cueYouTubeSong(pendingYoutubeSong, pendingYoutubePlay);
                }
                if (pendingYoutubeNavigation) {
                    const direction = pendingYoutubeNavigation;
                    pendingYoutubeNavigation = 0;
                    setTimeout(() => {
                        if (direction > 0) youtubePlayerApi.nextVideo();
                        else youtubePlayerApi.previousVideo();
                    }, 500);
                }
                updateYouTubeSongTitle();
                updateProgress();
            },
            onStateChange: event => {
                const state = window.YT.PlayerState;
                if (youtubeFallbackVideoId && currentIndex >= 0) {
                    const song = songs[currentIndex];
                    if (
                        song.kind === "youtube" &&
                        getCurrentYouTubeVideoId(song) !== youtubeFallbackVideoId
                    ) {
                        clearYouTubeFallback();
                    }
                }
                updateYouTubeSongTitle();
                updatePlayButton(event.data === state.PLAYING);
                if (event.data === state.PLAYING) maximizeYouTubeVolume();
                if (event.data === state.CUED || event.data === state.PLAYING) {
                    disableYouTubeCaptions();
                    updatePlaybackSpeedOptions(
                        youtubePlayerApi.getAvailablePlaybackRates()
                    );
                    applyYoutubePlaybackRate();
                }
                updateProgress();
                if (
                    event.data === state.ENDED &&
                    currentIndex >= 0 &&
                    songs[currentIndex].kind === "youtube" &&
                    !songs[currentIndex].playlistId
                ) {
                    moveSong(1);
                }
            },
            onPlaybackRateChange: event => {
                currentPlaybackRate = Number(event.data) || 1;
                playbackSpeed.value = String(currentPlaybackRate);
                updatePlaybackSpeedOptions(
                    youtubePlayerApi.getAvailablePlaybackRates()
                );
            },
            onError: event => {
                const song = currentIndex >= 0 ? songs[currentIndex] : null;
                if (!song || song.kind !== "youtube") return;
                updateYouTubeSongTitle();
                showYouTubeFallback(song, event.data);
            }
        }
    };
    if (initialSong.videoId) options.videoId = initialSong.videoId;
    youtubePlayerApi = new window.YT.Player("youtubeEmbed", options);
}

function disableYouTubeCaptions() {
    if (
        youtubePlayerReady &&
        typeof youtubePlayerApi.unloadModule === "function"
    ) {
        youtubePlayerApi.unloadModule("captions");
    }
}

function getCurrentYouTubeVideoId(song) {
    if (youtubePlayerReady) {
        if (typeof youtubePlayerApi.getVideoData === "function") {
            const videoData = youtubePlayerApi.getVideoData();
            if (videoData && /^[\w-]{11}$/.test(videoData.video_id || "")) {
                return videoData.video_id;
            }
        }
        if (typeof youtubePlayerApi.getVideoUrl === "function") {
            const parsed = parseYouTubeUrl(youtubePlayerApi.getVideoUrl());
            if (parsed && parsed.videoId) return parsed.videoId;
        }
    }
    return song.videoId || null;
}

function updateYouTubeSongTitle() {
    if (
        !youtubePlayerReady ||
        currentIndex < 0 ||
        songs[currentIndex].kind !== "youtube" ||
        typeof youtubePlayerApi.getVideoData !== "function"
    ) {
        return;
    }

    const song = songs[currentIndex];
    const videoData = youtubePlayerApi.getVideoData();
    const title = videoData && typeof videoData.title === "string"
        ? videoData.title.trim()
        : "";
    if (song.videoId && !song.playlistId && videoData.video_id !== song.videoId) return;
    const artist = videoData && typeof videoData.author === "string"
        ? videoData.author.trim()
        : "";
    if (artist) song.artist = artist;
    if (!title || song.name === title) return;

    song.name = title;
    document.getElementById("nowPlaying").textContent = title;
    renderSongList();
}

function clearYouTubeFallback() {
    const fallback = document.getElementById("youtubeFallback");
    const fallbackMessage = document.getElementById("youtubeFallbackMessage").textContent;
    if (document.getElementById("saveStatus").textContent === fallbackMessage) {
        setSaveStatus("Siap");
    }
    fallback.hidden = true;
    mediaControls.hidden = false;
    document.getElementById("playButton").disabled = false;
    youtubeFallbackVideoId = null;
}

function showYouTubeFallback(song, errorCode) {
    const restricted = errorCode === 101 || errorCode === 150;
    const message = restricted
        ? "YouTube atau pemilik video membatasi pemutaran di dalam aplikasi (kode " + errorCode + "). Rating tetap bisa diberikan di sini."
        : "YouTube tidak dapat memutar video ini di dalam aplikasi (kode " + errorCode + ").";
    const videoId = getCurrentYouTubeVideoId(song);
    let isMusicUrl = false;
    if (song.sourceUrl) {
        isMusicUrl = new URL(song.sourceUrl).hostname.toLowerCase() === "music.youtube.com";
    }
    const link = document.getElementById("youtubeFallbackLink");
    link.href = videoId
        ? "https://" + (isMusicUrl ? "music.youtube.com" : "www.youtube.com") +
            "/watch?v=" + encodeURIComponent(videoId)
        : "https://music.youtube.com/playlist?list=" + encodeURIComponent(song.playlistId);
    link.textContent = link.href.includes("music.youtube.com")
        ? "Buka di YouTube Music"
        : "Buka di YouTube";
    youtubeFallbackVideoId = videoId;
    document.getElementById("youtubeFallbackMessage").textContent = message;
    document.getElementById("youtubeFallback").hidden = false;
    mediaControls.hidden = true;
    document.getElementById("playButton").disabled = true;
    setSaveStatus(message, true);
}

function cueYouTubeSong(song, autoplay = false) {
    pendingYoutubeSong = song;
    pendingYoutubePlay = autoplay;
    if (!youtubePlayerApi || !youtubePlayerReady) {
        ensureYouTubeApi();
        return;
    }

    if (song.playlistId) {
        const load = autoplay ? "loadPlaylist" : "cuePlaylist";
        youtubePlayerApi[load]({
            listType: "playlist",
            list: song.playlistId,
            index: 0
        });
    } else if (autoplay) {
        youtubePlayerApi.loadVideoById(song.videoId);
    } else {
        youtubePlayerApi.cueVideoById(song.videoId);
    }
    maximizeYouTubeVolume();
    pendingYoutubePlay = false;
}

function updatePlayButton(isPlaying) {
    const button = document.getElementById("playButton");
    button.textContent = isPlaying ? "Ⅱ" : "▶";
    button.title = isPlaying ? "Jeda" : "Putar";
    button.setAttribute("aria-label", isPlaying ? "Jeda" : "Putar");
}

function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const minutes = Math.floor(seconds / 60);
    const remaining = Math.floor(seconds % 60);
    return minutes + ":" + String(remaining).padStart(2, "0");
}

function getPlaybackDuration() {
    if (currentIndex < 0) return 0;
    if (songs[currentIndex].kind !== "youtube") {
        return Number.isFinite(audio.duration) ? audio.duration : 0;
    }
    if (!youtubePlayerReady) return 0;
    const duration = youtubePlayerApi.getDuration();
    return Number.isFinite(duration) ? duration : 0;
}

function updateProgress() {
    if (currentIndex < 0) {
        seekBar.disabled = true;
        seekBar.value = "0";
        document.getElementById("currentTime").textContent = "0:00";
        document.getElementById("durationTime").textContent = "0:00";
        return;
    }

    const duration = getPlaybackDuration();
    const isYoutube = songs[currentIndex].kind === "youtube";
    const current = isYoutube && youtubePlayerReady
        ? youtubePlayerApi.getCurrentTime()
        : audio.currentTime;
    const currentTime = Number.isFinite(current) ? current : 0;
    document.getElementById("durationTime").textContent = formatTime(duration);
    seekBar.disabled = duration <= 0;
    if (seekInteraction) return;
    if (pendingSeekTarget !== null) {
        const seekTolerance = isYoutube ? 1.5 : 0.5;
        if (Math.abs(currentTime - pendingSeekTarget) <= seekTolerance) {
            pendingSeekTarget = null;
        } else if (Date.now() < pendingSeekExpiresAt) {
            seekBar.value = duration > 0
                ? String(Math.min(1000, Math.max(0, pendingSeekTarget / duration * 1000)))
                : "0";
            document.getElementById("currentTime").textContent = formatTime(pendingSeekTarget);
            return;
        } else {
            pendingSeekTarget = null;
        }
    }
    seekBar.value = duration > 0
        ? String(Math.min(1000, Math.max(0, currentTime / duration * 1000)))
        : "0";
    document.getElementById("currentTime").textContent = formatTime(currentTime);
}

function previewSeekPosition() {
    const duration = getPlaybackDuration();
    if (duration <= 0) return;
    seekInteraction = true;
    document.getElementById("currentTime").textContent =
        formatTime(duration * Number(seekBar.value) / 1000);
}

function seekPlayback() {
    const duration = getPlaybackDuration();
    if (duration <= 0 || currentIndex < 0) {
        seekInteraction = false;
        pendingSeekTarget = null;
        updateProgress();
        return;
    }
    const target = duration * Number(seekBar.value) / 1000;
    if (songs[currentIndex].kind === "youtube") {
        if (youtubePlayerReady) {
            youtubePlayerApi.seekTo(target, true);
            pendingSeekTarget = target;
            pendingSeekExpiresAt = Date.now() + 5000;
        }
    } else {
        audio.currentTime = target;
        pendingSeekTarget = target;
        pendingSeekExpiresAt = Date.now() + 5000;
    }
    seekInteraction = false;
    updateProgress();
}

function updatePlaybackSpeedOptions(availableRates) {
    const isYoutube = currentIndex >= 0 && songs[currentIndex].kind === "youtube";
    const supportedRates = isYoutube && Array.isArray(availableRates) && availableRates.length
        ? availableRates.map(Number)
        : null;

    for (const option of playbackSpeed.options) {
        option.disabled = Boolean(
            supportedRates && !supportedRates.includes(Number(option.value))
        );
    }

    if (
        supportedRates &&
        !supportedRates.includes(currentPlaybackRate)
    ) {
        const actualRate = youtubePlayerReady
            ? Number(youtubePlayerApi.getPlaybackRate())
            : 1;
        currentPlaybackRate = supportedRates.includes(actualRate)
            ? actualRate
            : supportedRates[0];
        playbackSpeed.value = String(currentPlaybackRate);
    } else {
        playbackSpeed.value = String(currentPlaybackRate);
    }
}

function applyYoutubePlaybackRate() {
    if (!youtubePlayerReady || currentIndex < 0 || songs[currentIndex].kind !== "youtube") return;
    const supportedRates = youtubePlayerApi.getAvailablePlaybackRates().map(Number);
    updatePlaybackSpeedOptions(supportedRates);
    if (supportedRates.includes(currentPlaybackRate)) {
        youtubePlayerApi.setPlaybackRate(currentPlaybackRate);
    }
}

function ensureAudioDspProcessor() {
    if (audioDspProcessor) {
        audioDspProcessor.resume().catch(error => {
            setSaveStatus("Gagal melanjutkan pemrosesan audio: " + error.message, true);
        });
        return Promise.resolve(audioDspProcessor);
    }
    if (audioDspSetupPromise) return audioDspSetupPromise;

    audioDspSetupPromise = createSoundTouchProcessor(audio)
        .then(processor => {
            audioDspProcessor = processor;
            if (currentIndex >= 0 && songs[currentIndex].kind !== "youtube") {
                processor.setPlaybackRate(audio.playbackRate);
            }
            setSaveStatus("Pemrosesan kecepatan berkualitas tinggi aktif untuk audio lokal.");
            return processor;
        })
        .catch(error => {
            audioDspSetupPromise = null;
            setSaveStatus(
                "Pemrosesan audio lanjutan tidak tersedia; memakai pemrosesan browser: " +
                error.message,
                true
            );
            return null;
        });
    return audioDspSetupPromise;
}

function applyLocalPlaybackRate(rate) {
    audio.playbackRate = rate;
    if (audioDspProcessor) {
        audioDspProcessor.setPlaybackRate(rate);
    } else if (rate !== 1) {
        ensureAudioDspProcessor();
    }
}

function playLocalAudio() {
    if (currentPlaybackRate !== 1) {
        ensureAudioDspProcessor();
    } else if (audioDspProcessor) {
        audioDspProcessor.resume().catch(error => {
            setSaveStatus("Gagal melanjutkan pemrosesan audio: " + error.message, true);
        });
    }
    audio.play().catch(error => setSaveStatus("Tidak dapat memutar file: " + error.message, true));
}

function maximizeYouTubeVolume() {
    if (!youtubePlayerReady || currentIndex < 0 || songs[currentIndex].kind !== "youtube") return;
    youtubePlayerApi.setVolume(100);
    youtubePlayerApi.unMute();
}

function changePlaybackSpeed() {
    const requestedRate = Number(playbackSpeed.value);
    if (!Number.isFinite(requestedRate)) return;

    if (currentIndex >= 0 && songs[currentIndex].kind === "youtube") {
        currentPlaybackRate = requestedRate;
        if (!youtubePlayerReady) return;
        const supportedRates = youtubePlayerApi.getAvailablePlaybackRates().map(Number);
        if (!supportedRates.includes(requestedRate)) {
            currentPlaybackRate = Number(youtubePlayerApi.getPlaybackRate()) || 1;
            playbackSpeed.value = String(currentPlaybackRate);
            updatePlaybackSpeedOptions(supportedRates);
            setSaveStatus("Video ini tidak mendukung kecepatan " + requestedRate + "×.", true);
            return;
        }
        youtubePlayerApi.setPlaybackRate(requestedRate);
    } else {
        currentPlaybackRate = requestedRate;
        if (currentIndex >= 0) applyLocalPlaybackRate(requestedRate);
    }
}

function togglePlay() {
    if (currentIndex < 0) {
        if (songs.length) selectSong(0);
        return;
    }
    if (songs[currentIndex].kind === "youtube") {
        ensureYouTubeApi();
        if (!youtubePlayerApi || !youtubePlayerReady) {
            pendingYoutubePlay = true;
            setSaveStatus("Menyiapkan pemutar YouTube...");
            return;
        }
        maximizeYouTubeVolume();
        if (youtubePlayerApi.getPlayerState() === window.YT.PlayerState.PLAYING) {
            youtubePlayerApi.pauseVideo();
        } else {
            youtubePlayerApi.playVideo();
        }
        return;
    }
    if (audio.paused) playLocalAudio();
    else audio.pause();
}

function moveSong(direction) {
    if (!songs.length) return;
    if (
        currentIndex >= 0 &&
        songs[currentIndex].kind === "youtube" &&
        songs[currentIndex].playlistId
    ) {
        clearYouTubeFallback();
        ensureYouTubeApi();
        if (youtubePlayerApi && youtubePlayerReady) {
            if (direction > 0) youtubePlayerApi.nextVideo();
            else youtubePlayerApi.previousVideo();
        } else {
            pendingYoutubeNavigation = direction;
        }
        return;
    }
    const index = currentIndex < 0 ? 0 : (currentIndex + direction + songs.length) % songs.length;
    selectSong(index, true);
}

function normalizedRating(value) {
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed)) return 0;
    return Math.round(Math.max(0, Math.min(10, parsed)) * 10) / 10;
}

function pushRatingUndo(entry) {
    ratingUndoStack.push(entry);
    if (ratingUndoStack.length > 50) ratingUndoStack.shift();
    document.getElementById("undoButton").disabled = false;
}

function updateUndoButton() {
    document.getElementById("undoButton").disabled = ratingUndoStack.length === 0;
}

function updateRating(criterion, value, refreshCollection = true, recordUndo = true) {
    if (currentIndex < 0) return;
    const song = songs[currentIndex];
    const normalizedValue = normalizedRating(value);
    if (Number(ratings[song.id]?.[criterion] || 0) === normalizedValue) return;
    const previous = ratings[song.id] ? { ...ratings[song.id] } : null;
    if (recordUndo) {
        pushRatingUndo({
            type: "rating",
            songId: song.id,
            previous,
            clearedAt: ratingsClearedAt
        });
    }
    if (!ratings[song.id]) ratings[song.id] = {};
    const now = new Date().toISOString();
    ratings[song.id][criterion] = normalizedValue;
    ratings[song.id].rated = true;
    ratings[song.id].updatedAt = now;
    ratings[song.id].scoreTimestamps = {
        ...(ratings[song.id].scoreTimestamps || {}),
        [criterion]: now
    };
    delete ratings[song.id].deletedAt;
    const ratingItem = Array.from(document.querySelectorAll(".rating-item"))
        .find(item => item.dataset.criterion === criterion);
    if (ratingItem) {
        ratingItem.querySelector(".rating-value").textContent = normalizedValue.toFixed(1);
        ratingItem.querySelector('input[type="range"]').value = String(normalizedValue);
        ratingItem.querySelector(".rating-number").value = normalizedValue.toFixed(1);
    }
    scheduleSave();
    if (refreshCollection) renderSongList();
    updateResult();
    updateStatistics();
}

function adjustRating(criterion, amount) {
    if (currentIndex < 0) return;
    const songRating = ratings[songs[currentIndex].id] || {};
    updateRating(criterion, normalizedRating(songRating[criterion]) + amount);
}

function renderRatings() {
    const area = document.getElementById("ratingArea");
    area.replaceChildren();
    if (currentIndex < 0) {
        area.innerHTML = '<p class="empty">Pilih musik untuk mulai memberi rating.</p>';
        return;
    }

    const songRating = ratings[songs[currentIndex].id] || {};
    for (const item of criteria) {
        const value = normalizedRating(songRating[item.name]);
        const wrapper = document.createElement("div");
        wrapper.className = "rating-item";
        wrapper.dataset.criterion = item.name;

        const header = document.createElement("div");
        header.className = "rating-header";
        const label = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = item.name;
        const weight = document.createElement("div");
        weight.className = "weight";
        weight.textContent = "Bobot " + item.weight + "%";
        label.append(title, weight);
        const display = document.createElement("span");
        display.className = "rating-value";
        display.textContent = value.toFixed(1);
        header.append(label, display);

        const controls = document.createElement("div");
        controls.className = "rating-controls";
        const minus = document.createElement("button");
        minus.type = "button";
        minus.className = "step-button minus";
        minus.textContent = "−";
        minus.setAttribute("aria-label", "Kurangi rating " + item.name);
        minus.addEventListener("click", () => adjustRating(item.name, -0.1));

        const slider = document.createElement("input");
        slider.type = "range";
        slider.min = "0";
        slider.max = "10";
        slider.step = "0.1";
        slider.value = String(value);
        slider.setAttribute("aria-label", "Rating " + item.name);
        let previousSliderRecord = null;
        const recordSliderUndo = () => {
            const current = ratings[songs[currentIndex].id];
            if (current && Number(current[item.name]) !== Number(previousSliderRecord?.[item.name] || 0)) {
                pushRatingUndo({
                    type: "rating",
                    songId: songs[currentIndex].id,
                    previous: previousSliderRecord,
                    clearedAt: ratingsClearedAt
                });
            }
            previousSliderRecord = null;
        };
        const rememberSliderRecord = () => {
            const current = ratings[songs[currentIndex].id];
            previousSliderRecord = current ? { ...current } : null;
        };
        slider.addEventListener("pointerdown", rememberSliderRecord);
        slider.addEventListener("keydown", rememberSliderRecord);
        slider.addEventListener("input", () => updateRating(item.name, slider.value, false, false));
        slider.addEventListener("change", () => {
            recordSliderUndo();
            renderSongList();
        });
        slider.addEventListener("pointercancel", () => {
            recordSliderUndo();
            renderSongList();
        });

        const plus = document.createElement("button");
        plus.type = "button";
        plus.className = "step-button";
        plus.textContent = "+";
        plus.setAttribute("aria-label", "Tambah rating " + item.name);
        plus.addEventListener("click", () => adjustRating(item.name, 0.1));

        const number = document.createElement("input");
        number.className = "rating-number";
        number.type = "number";
        number.min = "0";
        number.max = "10";
        number.step = "0.1";
        number.value = value.toFixed(1);
        number.setAttribute("aria-label", "Nilai rating " + item.name);
        number.addEventListener("change", () => updateRating(item.name, number.value));

        controls.append(minus, slider, plus, number);
        wrapper.append(header, controls);
        area.appendChild(wrapper);
    }
}

function renderSongList() {
    const list = document.getElementById("songList");
    const keyword = songSearchQuery.toLowerCase();
    list.replaceChildren();
    const filtered = songs.filter(song =>
        (song.name + " " + (song.artist || "")).toLowerCase().includes(keyword)
    );
    const sorted = [...filtered];
    if (songSortOrder === "name") {
        sorted.sort((left, right) => left.name.localeCompare(right.name));
    } else if (songSortOrder === "score-desc" || songSortOrder === "score-asc") {
        const direction = songSortOrder === "score-desc" ? -1 : 1;
        sorted.sort((left, right) => {
            const leftScore = getScore(left.id);
            const rightScore = getScore(right.id);
            if (leftScore.rated !== rightScore.rated) return leftScore.rated ? -1 : 1;
            return direction * (leftScore.value - rightScore.value) ||
                left.name.localeCompare(right.name);
        });
    }
    if (!filtered.length) {
        const empty = document.createElement("p");
        empty.className = "empty";
        empty.textContent = songs.length ? "Musik tidak ditemukan." : "Belum ada musik. Pilih file atau masukkan tautan YouTube.";
        list.appendChild(empty);
        return;
    }

    for (const song of sorted) {
        const index = songs.indexOf(song);
        const score = getScore(song.id);
        const row = document.createElement("div");
        row.className = "song-row";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "song-item" + (index === currentIndex ? " active" : "");
        const name = document.createElement("span");
        name.className = "song-name";
        name.textContent = song.name;
        const meta = document.createElement("span");
        meta.className = "song-meta";
        meta.textContent = battleActive
            ? "Kandidat battle"
            : [
                song.artist || "",
                score.rated ? "Skor: " + score.value.toFixed(2) : "Belum dinilai"
            ].filter(Boolean).join(" • ");
        button.append(name, meta);
        button.addEventListener("click", () => selectSong(index));
        let download = null;
        if (song.kind === "audio" && typeof song.url === "string") {
            if (song.url.startsWith("/music/")) {
                const downloadUrl = new URL(song.url, window.location.href);
                downloadUrl.searchParams.set("download", "1");
                download = document.createElement("a");
                download.href = downloadUrl.href;
            } else if (song.url.startsWith("blob:")) {
                download = document.createElement("a");
                download.href = song.url;
            }
        }
        if (download) {
            download.className = "download-song-button";
            download.textContent = "Unduh";
            download.download = song.name;
            download.setAttribute("aria-label", "Unduh " + song.name + " ke perangkat");
            download.title = "Unduh ke perangkat";
        }
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "remove-song-button";
        remove.textContent = "×";
        remove.setAttribute("aria-label", "Hapus " + song.name + " dari koleksi");
        remove.title = "Hapus dari koleksi";
        remove.addEventListener("click", () => removeSong(index));
        row.append(button);
        if (download) row.append(download);
        row.append(remove);
        list.appendChild(row);
    }
}

function persistRemovedSongIds() {
    try {
        localStorage.setItem("removedSongIds", JSON.stringify([...removedSongIds]));
        return true;
    } catch (error) {
        console.error("Gagal menyimpan daftar musik yang dihapus:", error);
        setSaveStatus("Gagal menyimpan perubahan koleksi: " + error.message, true);
        return false;
    }
}

function removeSong(index) {
    const song = songs[index];
    if (!song) return;
    removedSongIds.add(song.id);
    if (song.url && song.url.startsWith("blob:")) URL.revokeObjectURL(song.url);
    if (index === currentIndex) {
        audio.pause();
        audio.removeAttribute("src");
        if (youtubePlayerReady) youtubePlayerApi.pauseVideo();
        youtubePlayer.hidden = true;
        clearYouTubeFallback();
        currentIndex = -1;
        pendingYoutubeSong = null;
        pendingYoutubePlay = false;
        document.getElementById("nowPlaying").textContent = "Pilih musik untuk mulai.";
        mediaControls.hidden = true;
        renderRatings();
        updateResult();
    } else if (index < currentIndex) {
        currentIndex--;
    }
    songs.splice(index, 1);
    persistRemovedSongIds();
    renderSongList();
    updateStatistics();
    if (battleActive && songs.length < 2) stopBattle();
    else renderBattlePanel();
}

function undoRatingChange() {
    const entry = ratingUndoStack.pop();
    if (!entry) return;
    if (entry.type === "all") {
        ratings = entry.ratings;
        ratingsClearedAt = entry.clearedAt;
    } else if (entry.previous) {
        ratings[entry.songId] = entry.previous;
        ratingsClearedAt = entry.clearedAt;
    } else {
        delete ratings[entry.songId];
        ratingsClearedAt = entry.clearedAt;
    }
    updateUndoButton();
    renderRatings();
    renderSongList();
    updateResult();
    updateStatistics();
    scheduleSave();
}

function applySongSearch() {
    songSearchQuery = document.getElementById("searchInput").value.trim();
    renderSongList();
}

function updateResult() {
    const result = currentIndex < 0 ? { value: 0, rated: false } : getScore(songs[currentIndex].id);
    document.getElementById("finalScore").textContent = result.value.toFixed(2);
    document.getElementById("finalGrade").textContent = result.rated ? getGrade(result.value) : "Belum dinilai";
}

function updateStatistics() {
    let ratedCount = 0;
    let totalScore = 0;
    for (const song of songs) {
        const result = getScore(song.id);
        if (result.rated) {
            ratedCount++;
            totalScore += result.value;
        }
    }
    document.getElementById("totalSongs").textContent = String(songs.length);
    document.getElementById("ratedSongs").textContent = String(ratedCount);
    document.getElementById("averageScore").textContent =
        ratedCount ? (totalScore / ratedCount).toFixed(2) : "0.00";
}

function chooseBattlePair() {
    if (songs.length < 2) return null;
    const standings = new Map(
        calculateBattleStandings(battleMatches).map(item => [item.songId, item])
    );
    const appearanceCounts = new Map();
    const pairCounts = new Map();
    for (const match of battleMatches) {
        appearanceCounts.set(match.songA, (appearanceCounts.get(match.songA) || 0) + 1);
        appearanceCounts.set(match.songB, (appearanceCounts.get(match.songB) || 0) + 1);
        const key = [match.songA, match.songB].sort().join("\u001f");
        pairCounts.set(key, (pairCounts.get(key) || 0) + 1);
    }

    let bestPair = null;
    let bestScore = Infinity;
    const attempts = Math.min(100, songs.length * (songs.length - 1) * 2);
    for (let attempt = 0; attempt < attempts; attempt++) {
        const indexA = Math.floor(Math.random() * songs.length);
        let indexB = Math.floor(Math.random() * (songs.length - 1));
        if (indexB >= indexA) indexB++;
        const songA = songs[indexA];
        const songB = songs[indexB];
        const key = [songA.id, songB.id].sort().join("\u001f");
        const currentKey = battleCurrentPair
            ? [battleCurrentPair.songA.id, battleCurrentPair.songB.id].sort().join("\u001f")
            : "";
        if (songs.length > 2 && key === currentKey) continue;
        const ratingA = standings.get(songA.id)?.rating || 1500;
        const ratingB = standings.get(songB.id)?.rating || 1500;
        const score =
            (pairCounts.get(key) || 0) * 10000 +
            ((appearanceCounts.get(songA.id) || 0) + (appearanceCounts.get(songB.id) || 0)) * 100 +
            Math.abs(ratingA - ratingB) * 0.1 +
            Math.random() * 10;
        if (score < bestScore) {
            bestScore = score;
            bestPair = { songA, songB };
        }
    }
    if (!bestPair) {
        const [songA, songB] = songs;
        return { songA, songB };
    }
    return bestPair;
}

function setBattlePrivacy(hidden) {
    battleActive = hidden;
    document.querySelector(".rating-heading").hidden = hidden;
    document.getElementById("ratingArea").hidden = hidden;
    document.querySelector(".result").hidden = hidden;
    renderSongList();
}

function renderBattlePanel() {
    const startButton = document.getElementById("startBattleButton");
    if (!startButton) return;
    const activePairIsValid = battleCurrentPair &&
        songs.includes(battleCurrentPair.songA) &&
        songs.includes(battleCurrentPair.songB);
    if (battleActive && !activePairIsValid && songs.length >= 2) {
        battleCurrentPair = chooseBattlePair();
    }

    const count = battleMatches.length;
    document.getElementById("battleMatchCount").textContent = count + " duel tersimpan";
    document.getElementById("resetBattleButton").disabled = count === 0;
    startButton.disabled = songs.length < 2;
    startButton.hidden = battleActive;
    document.getElementById("stopBattleButton").hidden = !battleActive;
    document.getElementById("battleCurrent").hidden = !battleActive;
    document.getElementById("battleMessage").textContent = battleActive
        ? "Peringkat dan skor aspek disembunyikan agar pilihanmu tidak bias."
        : songs.length < 2
            ? "Tambahkan minimal dua lagu ke koleksi untuk mulai battle."
            : songs.length + " lagu siap dibandingkan. Pilih pemenang atau seri.";

    if (battleActive && battleCurrentPair) {
        const { songA, songB } = battleCurrentPair;
        document.getElementById("battleNameA").textContent = songA.name;
        document.getElementById("battleArtistA").textContent = songA.artist || "Artis tidak diketahui";
        document.getElementById("battleNameB").textContent = songB.name;
        document.getElementById("battleArtistB").textContent = songB.artist || "Artis tidak diketahui";
        document.getElementById("listenBattleA").textContent = "Putar " + songA.name;
        document.getElementById("listenBattleB").textContent = "Putar " + songB.name;
        document.getElementById("chooseBattleA").textContent = songA.name + " menang";
        document.getElementById("chooseBattleB").textContent = songB.name + " menang";
    }

    const currentSongs = new Set(songs.map(song => song.id));
    const names = new Map(songs.map(song => [song.id, song.name]));
    const standings = calculateBattleStandings(battleMatches)
        .filter(item => currentSongs.has(item.songId))
        .slice(0, 10);
    const rankingList = document.getElementById("battleRankingList");
    rankingList.replaceChildren();
    document.getElementById("battleRankingEmpty").hidden = standings.length > 0;
    for (const [index, standing] of standings.entries()) {
        const row = document.createElement("li");
        row.className = "battle-rank-row";
        const position = document.createElement("span");
        position.className = "battle-rank-position";
        position.textContent = String(index + 1);
        const song = document.createElement("span");
        song.className = "battle-rank-song";
        song.textContent = names.get(standing.songId) || standing.songId;
        const record = document.createElement("small");
        record.className = "battle-rank-record";
        record.textContent = standing.wins + " menang · " + standing.draws +
            " seri · " + standing.losses + " kalah · RD " + Math.round(standing.deviation);
        song.appendChild(record);
        const score = document.createElement("span");
        score.className = "battle-rank-score";
        score.textContent = Math.round(standing.rating);
        row.append(position, song, score);
        rankingList.appendChild(row);
    }
}

function startBattle() {
    if (songs.length < 2) {
        setSaveStatus("Tambahkan minimal dua lagu untuk memulai battle.", true);
        return;
    }
    battleCurrentPair = chooseBattlePair();
    setBattlePrivacy(true);
    renderBattlePanel();
    setSaveStatus("Battle dimulai. Dengarkan kedua lagu, lalu pilih hasilnya.");
}

function stopBattlePreview() {
    audio.pause();
    if (youtubePlayerReady) youtubePlayerApi.pauseVideo();
}

function stopBattle() {
    stopBattlePreview();
    battleCurrentPair = null;
    setBattlePrivacy(false);
    renderBattlePanel();
    setSaveStatus("Battle selesai.");
}

function playBattleCandidate(songId) {
    const index = songs.findIndex(song => song.id === songId);
    if (index < 0) {
        setSaveStatus("Lagu battle sudah tidak ada di koleksi.", true);
        return;
    }
    selectSong(index, true);
}

function recordBattleResult(result) {
    if (!battleCurrentPair || !["a", "b", "draw"].includes(result)) return;
    const { songA, songB } = battleCurrentPair;
    const match = {
        id: globalThis.crypto && typeof globalThis.crypto.randomUUID === "function"
            ? globalThis.crypto.randomUUID()
            : "battle-" + Date.now() + "-" + Math.random().toString(36).slice(2),
        songA: songA.id,
        songB: songB.id,
        nameA: songA.name,
        nameB: songB.name,
        result,
        createdAt: new Date(Math.max(
            Date.now(),
            (Date.parse(battleMatchesClearedAt || "") || 0) + 1
        )).toISOString()
    };
    battleMatches = mergeRatingSnapshots(
        getRatingSnapshot(),
        {
            schemaVersion: RATING_SCHEMA_VERSION,
            ratings: {},
            battleMatches: [match]
        },
        criterionNames
    ).battleMatches;
    stopBattlePreview();
    battleCurrentPair = chooseBattlePair();
    scheduleSave();
    renderBattlePanel();
    setSaveStatus("Hasil battle tersimpan. Siap untuk pasangan berikutnya.");
}

function skipBattlePair() {
    stopBattlePreview();
    battleCurrentPair = chooseBattlePair();
    renderBattlePanel();
    setSaveStatus("Pasangan lagu diganti.");
}

function resetBattleElo() {
    if (!battleMatches.length || !window.confirm(
        "Hapus semua hasil dan ranking battle? Rating aspek lagu tidak akan berubah."
    )) return;
    battleMatches = [];
    battleMatchesClearedAt = new Date().toISOString();
    battleCurrentPair = battleActive ? chooseBattlePair() : null;
    renderBattlePanel();
    scheduleSave();
}

function exportCsv() {
    if (!songs.length) {
        setSaveStatus("Belum ada musik untuk diekspor.", true);
        return;
    }
    const columns = [
        "ID lagu", "Nama lagu", "Artis", "Link YouTube", "Status penilaian",
        ...criteria.map(item => item.name), "Skor akhir", "Predikat"
    ];
    const rows = [columns];
    for (const song of songs) {
        const score = getScore(song.id);
        const songRating = ratings[song.id] || {};
        const metadata = getExportMetadata(song);
        rows.push([
            song.id,
            metadata.title,
            metadata.artist,
            metadata.youtubeUrl,
            score.rated ? "Sudah dinilai" : "Belum dinilai",
            ...criteria.map(item => normalizedRating(songRating[item.name]).toFixed(1)),
            score.value.toFixed(2),
            score.rated ? getGrade(score.value) : "Belum dinilai"
        ]);
    }
    const csv = rows.map(row => row.map(escapeCsvValue).join(",")).join("\r\n");
    downloadBlob("hasil-rating-musik.csv", "\uFEFF" + csv, "text/csv;charset=utf-8");
}

function exportBackup() {
    const backup = {
        format: "MusicRatingStudioBackup",
        schemaVersion: RATING_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        ratings: getRatingSnapshot(),
        songs: songs.filter(song => song.kind === "youtube").map(song => ({
            id: "youtube:" + song.videoId,
            name: song.name,
            artist: song.artist || "",
            kind: "youtube",
            videoId: song.videoId,
            sourceUrl: song.sourceUrl || ""
        }))
    };
    downloadBlob(
        "backup-music-rating-studio.json",
        JSON.stringify(backup, null, 2),
        "application/json;charset=utf-8"
    );
}

function downloadBlob(filename, content, type) {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([content], { type }));
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 0);
}

function getExportMetadata(song) {
    let title = song.name;
    let artist = song.artist || "";
    let youtubeUrl = "";

    if (song.kind === "audio") {
        title = title.replace(/\.[^.]+$/, "").replace(/\s+\[[\w-]{11}\]$/, "");
        const separator = title.indexOf(" - ");
        if (separator > 0) {
            artist = title.slice(0, separator).trim();
            title = title.slice(separator + 3).trim();
        }
    } else if (song.kind === "youtube") {
        if (song.videoId) {
            let host = "www.youtube.com";
            try {
                if (song.sourceUrl && new URL(song.sourceUrl).hostname.toLowerCase() === "music.youtube.com") {
                    host = "music.youtube.com";
                }
            } catch (error) {
                console.error("URL YouTube lagu tidak valid:", error);
            }
            youtubeUrl = "https://" + host + "/watch?v=" + encodeURIComponent(song.videoId);
        } else {
            youtubeUrl = song.sourceUrl || "";
        }
    }

    return { title, artist, youtubeUrl };
}

function escapeCsvValue(value) {
    const text = String(value);
    const safeText = /^[\t\r ]*[=+\-@]/.test(text) ? "'" + text : text;
    return '"' + safeText.replace(/"/g, '""') + '"';
}

function addImportedSongs(importedSongs) {
    let added = 0;
    let unhidden = false;
    for (const song of importedSongs) {
        if (!song || !/^[\w-]{11}$/.test(song.videoId || "")) continue;
        const id = "youtube:" + song.videoId;
        if (removedSongIds.delete(id)) unhidden = true;
        migrateYoutubeRatingKeys(song.videoId);
        const existing = songs.find(item => item.id === id);
        if (existing) {
            if (song.name) existing.name = song.name;
            if (song.artist) existing.artist = song.artist;
            continue;
        }
        songs.push({
            id,
            name: typeof song.name === "string" && song.name.trim()
                ? song.name.trim()
                : "YouTube • " + song.videoId,
            artist: typeof song.artist === "string" ? song.artist.trim() : "",
            kind: "youtube",
            videoId: song.videoId,
            sourceUrl: "https://www.youtube.com/watch?v=" +
                encodeURIComponent(song.videoId)
        });
        added++;
    }
    if (unhidden) persistRemovedSongIds();
    return added;
}

async function importBackupFile(file) {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
        throw new Error("File impor melebihi batas 10 MB.");
    }
    const text = await file.text();
    let incoming;
    let importedSongs = [];
    if (file.name.toLowerCase().endsWith(".csv")) {
        const parsed = parseRatingCsv(text, criteria);
        incoming = parsed.snapshot;
        importedSongs = parsed.songs;
    } else {
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            throw new Error("File JSON tidak valid: " + error.message);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Format backup JSON tidak valid.");
        }
        if (
            parsed.schemaVersion !== undefined &&
            (!Number.isInteger(parsed.schemaVersion) ||
                parsed.schemaVersion > RATING_SCHEMA_VERSION)
        ) {
            throw new Error("Versi backup JSON tidak didukung.");
        }
        const rawSnapshot = parsed.format === "MusicRatingStudioBackup"
            ? parsed.ratings
            : parsed;
        if (
            parsed.format === "MusicRatingStudioBackup" &&
            (!rawSnapshot || typeof rawSnapshot !== "object" || Array.isArray(rawSnapshot))
        ) {
            throw new Error("Backup JSON tidak memiliki data rating yang valid.");
        }
        incoming = normalizeRatingSnapshot(rawSnapshot, criterionNames);
        if (Array.isArray(parsed.songs)) importedSongs = parsed.songs;
    }
    if (!Object.keys(incoming.ratings).length && !importedSongs.length) {
        throw new Error("File tidak berisi rating atau metadata lagu yang dapat diimpor.");
    }
    const importedAt = new Date().toISOString();
    for (const record of Object.values(incoming.ratings)) {
        if (!record.deletedAt) record.updatedAt = importedAt;
    }
    if (!window.confirm("Gabungkan rating dari file ini dengan rating yang ada?")) return;
    applyRatingSnapshot(mergeRatingSnapshots(
        getRatingSnapshot(),
        incoming,
        criterionNames
    ));
    const songsAdded = addImportedSongs(importedSongs);
    setSaveStatus("Impor selesai. " + songsAdded + " lagu YouTube ditambahkan.");
    await saveRatings();
    renderSongList();
    renderRatings();
    updateResult();
    updateStatistics();
    renderBattlePanel();
}

async function downloadYouTubeAudio() {
    const url = document.getElementById("youtubeUrl").value.trim();
    const parsed = parseYouTubeUrl(url);
    if (!parsed) {
        setSaveStatus("Masukkan tautan YouTube yang valid sebelum mengunduh.", true);
        return;
    }
    const button = document.getElementById("downloadButton");
    button.disabled = true;
    button.textContent = parsed.playlistId ? "Memuat daftar lagu..." : "Menyiapkan unduhan...";
    try {
        if (parsed.playlistId) {
            await loadPlaylistForDownload(url);
            return;
        }
        await startDownload(url, null, button);
    } catch (error) {
        setSaveStatus(error instanceof TypeError
            ? "Tidak dapat menghubungi server Python. " + serverHelp
            : error.message, true);
    } finally {
        button.disabled = false;
        button.textContent = "Unduh MP3 ke perangkat";
    }
}

async function loadPlaylistForDownload(url) {
    setSaveStatus("Membaca daftar lagu playlist...");
    const result = await fetchYouTubePlaylist(url);
    downloadPlaylistTracks = result.tracks;
    downloadPlaylistUrl = url;
    const list = document.getElementById("playlistTracks");
    list.replaceChildren();
    for (const track of downloadPlaylistTracks) {
        const label = document.createElement("label");
        label.className = "playlist-track";
        const checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        checkbox.checked = true;
        checkbox.value = String(track.index);
        checkbox.addEventListener("change", updatePlaylistSummary);
        const title = document.createElement("span");
        title.textContent = track.index + ". " + track.title;
        const id = document.createElement("small");
        id.textContent = "YouTube ID: " + track.videoId;
        title.appendChild(id);
        label.append(checkbox, title);
        list.appendChild(label);
    }
    document.getElementById("playlistSummary").textContent =
        result.title + " — " + downloadPlaylistTracks.length + " lagu";
    document.getElementById("playlistPicker").hidden = false;
    document.getElementById("downloadButton").hidden = true;
    updatePlaylistSummary();
    setSaveStatus("Pilih lagu yang ingin diunduh.");
}

async function fetchYouTubePlaylist(url) {
    const response = await fetch("/api/playlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
    });
    const result = await readJsonResponse(response);
    if (!response.ok) throw new Error(result.error || "Gagal membaca playlist.");
    return result;
}

function updatePlaylistSummary() {
    const checkboxes = Array.from(
        document.querySelectorAll("#playlistTracks input[type=checkbox]")
    );
    const selectedCount = checkboxes.filter(checkbox => checkbox.checked).length;
    const count = document.getElementById("downloadSelectedButton");
    count.disabled = selectedCount === 0 || selectedCount > 1000;
    count.textContent = selectedCount > 1000
        ? "Pilih maksimal 1.000 lagu"
        : "Unduh " + selectedCount + " lagu terpilih";
}

function setAllPlaylistTracks(checked) {
    document.querySelectorAll("#playlistTracks input[type=checkbox]").forEach(checkbox => {
        checkbox.checked = checked;
    });
    updatePlaylistSummary();
}

function closePlaylistPicker() {
    document.getElementById("playlistPicker").hidden = true;
    document.getElementById("downloadButton").hidden = false;
    downloadPlaylistTracks = [];
    downloadPlaylistUrl = "";
}

function setPlaylistBusy(busy) {
    const picker = document.getElementById("playlistPicker");
    picker.setAttribute("aria-busy", String(busy));
    picker.querySelectorAll('input[type="checkbox"]').forEach(checkbox => {
        checkbox.disabled = busy;
    });
    for (const id of ["selectAllTracks", "clearTrackSelection", "cancelPlaylistButton"]) {
        document.getElementById(id).disabled = busy;
    }
    document.getElementById("playlistBusyHint").hidden = !busy;
}

async function startDownload(url, playlistItems, button) {
    const progress = document.getElementById("downloadProgress");
    const progressBar = document.getElementById("downloadProgressBar");
    const fileLinks = document.getElementById("downloadFileLinks");
    progress.hidden = false;
    progress.dataset.state = "running";
    progressBar.value = 0;
    fileLinks.replaceChildren();
    document.getElementById("downloadProgressLabel").textContent = "Menyiapkan unduhan...";
    document.getElementById("downloadProgressPercent").textContent = "0%";
    document.getElementById("downloadProgressDetail").textContent = "";
    if (playlistItems) setPlaylistBusy(true);
    button.disabled = true;
    button.textContent = "Sedang mengunduh...";
    setSaveStatus("Menyiapkan file untuk diunduh ke perangkat ini.");

    try {
        const response = await fetch("/api/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                url,
                ...(playlistItems ? { playlistItems } : {})
            })
        });
        const result = await readJsonResponse(response);
        if (!response.ok) throw new Error(result.error || "Unduhan gagal.");
        const completed = await pollDownload(result.jobId);
        let automaticDownloadUrl = null;
        let restoredDownload = false;
        progress.dataset.state = "completed";
        document.getElementById("downloadProgressLabel").textContent = "Unduhan selesai";
        document.getElementById("downloadProgressPercent").textContent = "100%";
        document.getElementById("downloadProgressDetail").textContent = completed.files.length
            ? completed.files.length === 1
                ? "File sedang dikirim ke browser. Jika unduhan tidak dimulai, ketuk tautan ini. Daftar pilihan tetap tersedia:"
                : "Ketuk setiap lagu untuk mengunduhnya ke perangkat ini. Daftar pilihan tetap tersedia:"
            : "Unduhan selesai, tetapi server tidak melaporkan file yang dibuat.";
        for (const file of completed.files) {
            if (removedSongIds.delete("download:" + file)) restoredDownload = true;
            const link = document.createElement("a");
            link.href = "/music/" + encodeURIComponent(file) + "?download=1";
            link.download = file;
            link.className = "download-file-link";
            link.textContent = file;
            fileLinks.appendChild(link);
        }
        if (restoredDownload) persistRemovedSongIds();
        if (completed.files.length === 1) {
            automaticDownloadUrl = fileLinks.firstElementChild.href;
            setSaveStatus("Mengirim file ke unduhan browser perangkat ini...");
        } else if (completed.files.length > 1) {
            setSaveStatus("Unduhan selesai. Ketuk setiap nama lagu untuk menyimpannya di perangkat ini.");
        } else {
            setSaveStatus("Unduhan selesai, tetapi server tidak melaporkan file yang dibuat.", true);
        }
        await refreshDownloads();
        if (automaticDownloadUrl) fileLinks.firstElementChild.click();
        await new Promise(resolve => setTimeout(resolve, 3000));
        progress.hidden = true;
        if (playlistItems) closePlaylistPicker();
    } catch (error) {
        progress.dataset.state = "failed";
        document.getElementById("downloadProgressLabel").textContent = "Unduhan gagal";
        document.getElementById("downloadProgressDetail").textContent = error.message;
        setSaveStatus(error instanceof TypeError
            ? "Tidak dapat menghubungi server Python. " + serverHelp
            : error.message, true);
    } finally {
        button.disabled = false;
        if (playlistItems) setPlaylistBusy(false);
        if (button.id === "downloadSelectedButton") {
            updatePlaylistSummary();
        } else {
            button.textContent = "Unduh MP3 ke perangkat";
        }
    }
}

async function pollDownload(jobId) {
    while (true) {
        const response = await fetch("/api/download/" + encodeURIComponent(jobId));
        const job = await readJsonResponse(response);
        if (!response.ok) throw new Error(job.error || "Gagal membaca progres unduhan.");

        const percent = Math.max(0, Math.min(100, Number(job.progress) || 0));
        document.getElementById("downloadProgressBar").value = percent;
        document.getElementById("downloadProgressPercent").textContent = Math.floor(percent) + "%";
        document.getElementById("downloadProgressLabel").textContent = job.message || "Mengunduh...";
        document.getElementById("downloadProgressDetail").textContent =
            job.currentPercent !== undefined
                ? "Progres lagu saat ini: " + job.currentPercent + "%"
                : "";
        if (job.status === "completed") return job;
        if (job.status === "failed") throw new Error(job.error || "Unduhan gagal.");
        await new Promise(resolve => setTimeout(resolve, 700));
    }
}

async function updateEngine() {
    const button = document.getElementById("engineButton");
    button.disabled = true;
    button.textContent = "Memperbarui...";
    try {
        const response = await fetch("/api/engine/update", { method: "POST" });
        const result = await readJsonResponse(response);
        if (!response.ok) throw new Error(result.error || "Gagal memperbarui yt-dlp.");
        document.getElementById("engineStatus").textContent = "yt-dlp " + result.version + " siap";
        setSaveStatus("yt-dlp siap digunakan.");
    } catch (error) {
        setSaveStatus(error instanceof TypeError
            ? "Tidak dapat menghubungi server Python. " + serverHelp
            : error.message, true);
    } finally {
        button.disabled = false;
        button.textContent = "Pasang / perbarui yt-dlp";
    }
}

async function checkEngine() {
    try {
        const response = await fetch("/api/status");
        if (response.status === 404) {
            hostedStatic = true;
            document.getElementById("downloadButton").hidden = true;
            document.getElementById("engineButton").hidden = true;
            document.getElementById("clearPermanentButton").hidden = true;
            document.getElementById("engineStatus").textContent =
                "Unduhan MP3 dan playlist tersedia melalui server Python lokal.";
            document.querySelector("footer").textContent =
                "Rating tersimpan di browser ini. File lokal dan playlist tidak diunggah ke server.";
            return;
        }
        const result = await readJsonResponse(response);
        if (!response.ok) throw new Error(result.error || "Gagal memeriksa yt-dlp.");
        document.getElementById("clearPermanentButton").hidden = false;
        document.getElementById("engineStatus").textContent = !result.ytDlpAvailable
            ? "yt-dlp belum terpasang"
            : result.ffmpegAvailable
                ? "yt-dlp dan FFmpeg siap"
                : "FFmpeg belum terpasang (diperlukan untuk MP3)";
    } catch (error) {
        document.getElementById("engineStatus").textContent = error instanceof TypeError
            ? "Jalankan server Python untuk unduh MP3"
            : error.message;
    }
}

document.getElementById("chooseFileButton").addEventListener("click", () => {
    document.getElementById("fileInput").click();
});
document.getElementById("fileInput").addEventListener("change", event => {
    loadFiles(event.target.files);
    event.target.value = "";
});
document.getElementById("previewButton").addEventListener("click", previewYouTube);
document.getElementById("youtubeUrl").addEventListener("keydown", event => {
    if (event.key === "Enter") previewYouTube();
});
document.getElementById("downloadButton").addEventListener("click", downloadYouTubeAudio);
document.getElementById("downloadSelectedButton").addEventListener("click", event => {
    const items = Array.from(
        document.querySelectorAll("#playlistTracks input[type=checkbox]:checked")
    ).map(checkbox => Number(checkbox.value));
    if (!items.length) {
        setSaveStatus("Pilih minimal satu lagu dari playlist.", true);
        return;
    }
    if (items.length > 1000) {
        setSaveStatus("Maksimal 1.000 lagu dapat diunduh sekaligus.", true);
        return;
    }
    startDownload(downloadPlaylistUrl, items, event.currentTarget);
});
document.getElementById("selectAllTracks").addEventListener("click", () => setAllPlaylistTracks(true));
document.getElementById("clearTrackSelection").addEventListener("click", () => setAllPlaylistTracks(false));
document.getElementById("cancelPlaylistButton").addEventListener("click", closePlaylistPicker);
document.getElementById("engineButton").addEventListener("click", updateEngine);
document.getElementById("searchButton").addEventListener("click", applySongSearch);
document.getElementById("searchInput").addEventListener("keydown", event => {
    if (event.key === "Enter") {
        event.preventDefault();
        applySongSearch();
    }
});
document.getElementById("sortSelect").addEventListener("change", event => {
    songSortOrder = event.currentTarget.value;
    renderSongList();
});
document.getElementById("previousButton").addEventListener("click", () => moveSong(-1));
document.getElementById("nextButton").addEventListener("click", () => moveSong(1));
document.getElementById("playButton").addEventListener("click", togglePlay);
document.getElementById("startBattleButton").addEventListener("click", startBattle);
document.getElementById("stopBattleButton").addEventListener("click", stopBattle);
document.getElementById("listenBattleA").addEventListener("click", () => {
    if (battleCurrentPair) playBattleCandidate(battleCurrentPair.songA.id);
});
document.getElementById("listenBattleB").addEventListener("click", () => {
    if (battleCurrentPair) playBattleCandidate(battleCurrentPair.songB.id);
});
document.getElementById("chooseBattleA").addEventListener("click", () => recordBattleResult("a"));
document.getElementById("chooseBattleB").addEventListener("click", () => recordBattleResult("b"));
document.getElementById("drawBattle").addEventListener("click", () => recordBattleResult("draw"));
document.getElementById("skipBattle").addEventListener("click", skipBattlePair);
document.getElementById("resetBattleButton").addEventListener("click", resetBattleElo);
document.getElementById("exportButton").addEventListener("click", exportCsv);
document.getElementById("backupButton").addEventListener("click", exportBackup);
document.getElementById("importButton").addEventListener("click", () => {
    document.getElementById("importInput").click();
});
document.getElementById("importInput").addEventListener("change", async event => {
    const input = event.currentTarget;
    try {
        await importBackupFile(input.files[0]);
    } catch (error) {
        console.error("Gagal mengimpor rating:", error);
        setSaveStatus("Impor gagal: " + error.message, true);
    } finally {
        input.value = "";
    }
});
document.getElementById("undoButton").addEventListener("click", undoRatingChange);
document.getElementById("resetButton").addEventListener("click", async () => {
    if (!Object.keys(ratings).length || !window.confirm("Hapus semua rating yang tersimpan?")) return;
    pushRatingUndo({
        type: "all",
        ratings: JSON.parse(JSON.stringify(ratings)),
        clearedAt: ratingsClearedAt
    });
    ratings = {};
    ratingsClearedAt = new Date().toISOString();
    renderRatings();
    renderSongList();
    updateResult();
    updateStatistics();
    renderBattlePanel();
    await saveRatings();
});
function clearCollectionFromApp() {
    for (const song of songs) {
        removedSongIds.add(song.id);
        if (song.url && song.url.startsWith("blob:")) URL.revokeObjectURL(song.url);
    }
    if (battleActive) stopBattle();
    songs = [];
    currentIndex = -1;
    audio.pause();
    audio.removeAttribute("src");
    if (youtubePlayerReady) youtubePlayerApi.pauseVideo();
    youtubePlayer.hidden = true;
    clearYouTubeFallback();
    pendingYoutubeSong = null;
    pendingYoutubePlay = false;
    document.getElementById("nowPlaying").textContent = "Pilih musik untuk mulai.";
    mediaControls.hidden = true;
    const collectionSaved = persistRemovedSongIds();
    renderSongList();
    renderRatings();
    updateResult();
    updateStatistics();
    renderBattlePanel();
    return collectionSaved;
}

document.getElementById("clearCollectionButton").addEventListener("click", () => {
    if (!songs.length || !window.confirm(
        "Kosongkan koleksi dari aplikasi ini? File yang sudah diunduh tidak akan dihapus dari perangkat."
    )) return;
    if (clearCollectionFromApp()) {
        setSaveStatus("Koleksi dikosongkan. File unduhan tetap tersimpan di perangkat.");
    }
});
document.getElementById("clearPermanentButton").addEventListener("click", async event => {
    const button = event.currentTarget;
    if (!window.confirm(
        "Hapus permanen semua file audio di folder unduhan server dan kosongkan koleksi? " +
        "File lokal pilihan browser dan rating lagu tidak ikut dihapus."
    )) return;
    button.disabled = true;
    button.textContent = "Menghapus...";
    try {
        const response = await fetch("/api/downloads/clear", { method: "POST" });
        const result = await readJsonResponse(response);
        if (!response.ok) {
            if (result.deletedCount > 0) await refreshDownloads();
            const partial = result.deletedCount
                ? " " + result.deletedCount + " file sudah terhapus sebelum proses terhenti."
                : "";
            throw new Error((result.error || "Gagal menghapus file unduhan.") + partial);
        }
        if (!clearCollectionFromApp()) {
            setSaveStatus(
                "File unduhan sudah dihapus, tetapi perubahan koleksi gagal disimpan.",
                true
            );
            return;
        }
        setSaveStatus(
            "Koleksi dikosongkan permanen. " + result.deletedCount + " file audio dihapus."
        );
    } catch (error) {
        console.error("Gagal mengosongkan koleksi permanen:", error);
        setSaveStatus(error instanceof TypeError
            ? "Tidak dapat menghubungi server Python. " + serverHelp
            : error.message, true);
    } finally {
        button.disabled = false;
        button.textContent = "Kosongkan permanen";
    }
});
window.onYouTubeIframeAPIReady = onYouTubeApiReady;
audio.addEventListener("ended", () => moveSong(1));
audio.addEventListener("play", () => updatePlayButton(true));
audio.addEventListener("pause", () => updatePlayButton(false));
audio.addEventListener("timeupdate", updateProgress);
audio.addEventListener("loadedmetadata", updateProgress);
audio.addEventListener("durationchange", updateProgress);
audio.addEventListener("seeked", updateProgress);
seekBar.addEventListener("input", previewSeekPosition);
seekBar.addEventListener("change", seekPlayback);
seekBar.addEventListener("pointercancel", () => {
    seekInteraction = false;
    updateProgress();
});
playbackSpeed.addEventListener("change", changePlaybackSpeed);
setInterval(updateProgress, 250);
document.addEventListener("keydown", event => {
    if (event.target.matches("input, textarea, button")) return;
    if (event.code === "Space") {
        event.preventDefault();
        togglePlay();
    } else if (event.code === "ArrowLeft") {
        moveSong(-1);
    } else if (event.code === "ArrowRight") {
        moveSong(1);
    }
});

async function initializeApp() {
    await checkEngine();
    try {
        const storedRemovedIds = JSON.parse(localStorage.getItem("removedSongIds") || "[]");
        if (Array.isArray(storedRemovedIds)) {
            removedSongIds = new Set(storedRemovedIds.filter(id => typeof id === "string"));
        }
    } catch (error) {
        console.error("Daftar lagu yang dihapus tidak valid:", error);
        setSaveStatus("Gagal membaca daftar koleksi tersembunyi: " + error.message, true);
    }
    await Promise.all([loadRatings(), refreshDownloads()]);
}

initializeApp();
