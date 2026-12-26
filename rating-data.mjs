export const RATING_SCHEMA_VERSION = 2;
const MAX_BATTLE_MATCHES = 2000;
const GLICKO_SCALE = 173.7178;
const GLICKO_TAU = 0.5;

function validTimestamp(value) {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function timestampValue(value) {
    return value ? Date.parse(value) : 0;
}

function normalizeBattleMatches(matches) {
    if (!Array.isArray(matches)) return [];
    const byId = new Map();
    for (const match of matches) {
        if (
            !match ||
            typeof match !== "object" ||
            typeof match.id !== "string" ||
            !match.id ||
            match.id.length > 100 ||
            typeof match.songA !== "string" ||
            typeof match.songB !== "string" ||
            !match.songA ||
            !match.songB ||
            match.songA === match.songB ||
            !["a", "b", "draw"].includes(match.result)
        ) continue;
        const createdAt = validTimestamp(match.createdAt);
        if (!createdAt) continue;
        byId.set(match.id, {
            id: match.id,
            songA: match.songA,
            songB: match.songB,
            nameA: typeof match.nameA === "string" ? match.nameA.slice(0, 200) : "",
            nameB: typeof match.nameB === "string" ? match.nameB.slice(0, 200) : "",
            result: match.result,
            createdAt
        });
    }
    return [...byId.values()]
        .sort((left, right) =>
            timestampValue(left.createdAt) - timestampValue(right.createdAt) ||
            left.id.localeCompare(right.id)
        )
        .slice(-MAX_BATTLE_MATCHES);
}

function mergeBattleMatches(left, right) {
    return normalizeBattleMatches([...(left || []), ...(right || [])]);
}

export function normalizeRatingSnapshot(input, criterionNames) {
    const source = input && typeof input === "object" && !Array.isArray(input)
        ? input
        : {};
    const isVersioned = Number.isInteger(source.schemaVersion) &&
        source.ratings && typeof source.ratings === "object" &&
        !Array.isArray(source.ratings);
    const sourceRatings = isVersioned ? source.ratings : source;
    const clearedAt = isVersioned ? validTimestamp(source.clearedAt) : null;
    const battleMatchesClearedAt = isVersioned
        ? validTimestamp(source.battleMatchesClearedAt)
        : null;
    const battleMatches = isVersioned
        ? normalizeBattleMatches(source.battleMatches).filter(match =>
            timestampValue(match.createdAt) > timestampValue(battleMatchesClearedAt)
        )
        : [];
    const ratings = {};

    for (const [songId, value] of Object.entries(sourceRatings)) {
        if (songId === "schemaVersion" || songId === "clearedAt") continue;
        if (!songId || !value || typeof value !== "object" || Array.isArray(value)) continue;
        const record = {};
        const scoreTimestamps = value.scoreTimestamps &&
            typeof value.scoreTimestamps === "object" &&
            !Array.isArray(value.scoreTimestamps)
            ? value.scoreTimestamps
            : {};
        const updatedAt = validTimestamp(value.updatedAt) || null;

        for (const name of criterionNames) {
            const score = Number(value[name]);
            if (Object.prototype.hasOwnProperty.call(value, name) &&
                Number.isFinite(score) && score >= 0 && score <= 10) {
                record[name] = Math.round(score * 10) / 10;
                record.scoreTimestamps = record.scoreTimestamps || {};
                record.scoreTimestamps[name] =
                    validTimestamp(scoreTimestamps[name]) || updatedAt;
            }
        }
        record.rated = typeof value.rated === "boolean"
            ? value.rated
            : criterionNames.some(name => Object.prototype.hasOwnProperty.call(record, name));
        record.updatedAt = updatedAt;
        const deletedAt = validTimestamp(value.deletedAt);
        if (deletedAt) record.deletedAt = deletedAt;
        if (Object.keys(record).some(key => criterionNames.includes(key)) ||
            record.rated || deletedAt) {
            ratings[songId] = record;
        }
    }

    return {
        schemaVersion: RATING_SCHEMA_VERSION,
        clearedAt,
        ratings,
        battleMatchesClearedAt,
        battleMatches
    };
}

export function mergeRatingSnapshots(first, second, criterionNames) {
    const left = normalizeRatingSnapshot(first, criterionNames);
    const right = normalizeRatingSnapshot(second, criterionNames);
    const clearedAt = timestampValue(right.clearedAt) >= timestampValue(left.clearedAt)
        ? right.clearedAt
        : left.clearedAt;
    const battleMatchesClearedAt =
        timestampValue(right.battleMatchesClearedAt) >= timestampValue(left.battleMatchesClearedAt)
            ? right.battleMatchesClearedAt
            : left.battleMatchesClearedAt;
    const ratings = {};

    for (const songId of new Set([
        ...Object.keys(left.ratings),
        ...Object.keys(right.ratings)
    ])) {
        const sources = [left.ratings[songId], right.ratings[songId]].filter(Boolean);
        const record = { rated: false, scoreTimestamps: {} };
        let updatedAt = null;
        let deletedAt = null;

        for (const source of sources) {
            if (timestampValue(source.updatedAt) > timestampValue(updatedAt)) {
                updatedAt = source.updatedAt;
            }
            if (timestampValue(source.deletedAt) > timestampValue(deletedAt)) {
                deletedAt = source.deletedAt;
            }
            record.rated = record.rated || source.rated;
            for (const name of criterionNames) {
                if (!Object.prototype.hasOwnProperty.call(source, name)) continue;
                const currentTime = timestampValue(record.scoreTimestamps[name]);
                const incomingTime = timestampValue(
                    source.scoreTimestamps && source.scoreTimestamps[name]
                );
                if (!Object.prototype.hasOwnProperty.call(record, name) ||
                    incomingTime >= currentTime) {
                    record[name] = source[name];
                    record.scoreTimestamps[name] =
                        source.scoreTimestamps && source.scoreTimestamps[name] || null;
                }
            }
        }
        record.updatedAt = updatedAt;
        if (deletedAt) record.deletedAt = deletedAt;

        if (clearedAt && timestampValue(record.updatedAt) <= timestampValue(clearedAt)) {
            continue;
        }
        if (Object.keys(record).some(key => criterionNames.includes(key)) ||
            record.rated || deletedAt) {
            ratings[songId] = record;
        }
    }
    return {
        schemaVersion: RATING_SCHEMA_VERSION,
        clearedAt,
        ratings,
        battleMatchesClearedAt,
        battleMatches: mergeBattleMatches(left.battleMatches, right.battleMatches)
            .filter(match =>
                timestampValue(match.createdAt) > timestampValue(battleMatchesClearedAt)
            )
    };
}

export function canonicalYoutubeId(value) {
    try {
        const parsed = new URL(value.trim());
        if (parsed.protocol !== "https:") return null;
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        if (!["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host)) {
            return null;
        }
        let videoId = host === "youtu.be"
            ? parsed.pathname.split("/")[1]
            : parsed.searchParams.get("v");
        const pathParts = parsed.pathname.split("/");
        if (["shorts", "embed"].includes(pathParts[1])) videoId = pathParts[2];
        return videoId && /^[\w-]{11}$/.test(videoId) ? videoId : null;
    } catch {
        return null;
    }
}

export function getWeightedScore(record, criteria) {
    if (!record || (
        record.deletedAt &&
        timestampValue(record.deletedAt) >= timestampValue(record.updatedAt)
    )) return { value: 0, rated: false };

    const value = criteria.reduce((total, criterion) => {
        const score = Number(record[criterion.name]) || 0;
        return total + score * criterion.weight / 100;
    }, 0);
    return {
        value,
        rated: typeof record.rated === "boolean"
            ? record.rated
            : criteria.some(criterion => Number(record[criterion.name]) > 0)
    };
}

function getGlickoValues(player) {
    return {
        mu: ((Number.isFinite(Number(player.rating)) ? Number(player.rating) : 1500) - 1500) /
            GLICKO_SCALE,
        phi: Math.max(30, Number(player.deviation) || 350) / GLICKO_SCALE,
        sigma: Number.isFinite(Number(player.volatility)) && Number(player.volatility) > 0
            ? Number(player.volatility)
            : 0.06
    };
}

function glickoG(phi) {
    return 1 / Math.sqrt(1 + 3 * phi * phi / (Math.PI * Math.PI));
}

function calculateVolatility(phi, sigma, delta, variance) {
    const a = Math.log(sigma * sigma);
    const f = value => {
        const exponential = Math.exp(value);
        const denominator = 2 * Math.pow(phi * phi + variance + exponential, 2);
        return exponential * (delta * delta - phi * phi - variance - exponential) /
            denominator - (value - a) / (GLICKO_TAU * GLICKO_TAU);
    };
    let lower = a;
    let upper;
    if (delta * delta > phi * phi + variance) {
        upper = Math.log(delta * delta - phi * phi - variance);
    } else {
        let step = 1;
        upper = a - step * GLICKO_TAU;
        while (f(upper) < 0 && step < 100) {
            step++;
            upper = a - step * GLICKO_TAU;
        }
    }

    let lowerValue = f(lower);
    let upperValue = f(upper);
    for (let iteration = 0; Math.abs(upper - lower) > 0.000001 && iteration < 100; iteration++) {
        const denominator = upperValue - lowerValue;
        if (denominator === 0) break;
        const candidate = lower +
            (lower - upper) * lowerValue / denominator;
        const candidateValue = f(candidate);
        if (candidateValue * upperValue < 0) {
            lower = upper;
            lowerValue = upperValue;
        } else {
            lowerValue /= 2;
        }
        upper = candidate;
        upperValue = candidateValue;
    }
    return Math.exp(lower / 2);
}

export function updateGlicko2(player, opponent, score) {
    if (![0, 0.5, 1].includes(score)) {
        throw new RangeError("Hasil battle Glicko-2 harus 0, 0.5, atau 1.");
    }
    const self = getGlickoValues(player);
    const other = getGlickoValues(opponent);
    const g = glickoG(other.phi);
    const expectedRaw = g * (self.mu - other.mu);
    const expected = expectedRaw >= 0
        ? 1 / (1 + Math.exp(-expectedRaw))
        : Math.exp(expectedRaw) / (1 + Math.exp(expectedRaw));
    const boundedExpected = Math.min(1 - 1e-12, Math.max(1e-12, expected));
    const variance = 1 / (g * g * boundedExpected * (1 - boundedExpected));
    const delta = variance * g * (score - expected);
    const sigma = calculateVolatility(self.phi, self.sigma, delta, variance);
    const preRatingDeviation = Math.sqrt(self.phi * self.phi + sigma * sigma);
    const newPhi = 1 / Math.sqrt(
        1 / (preRatingDeviation * preRatingDeviation) + 1 / variance
    );
    const newMu = self.mu + newPhi * newPhi * g * (score - expected);
    return {
        rating: 1500 + GLICKO_SCALE * newMu,
        deviation: GLICKO_SCALE * newPhi,
        volatility: sigma
    };
}

export function calculateBattleStandings(matches) {
    const standings = new Map();
    const getPlayer = songId => {
        if (!standings.has(songId)) {
            standings.set(songId, {
                songId,
                rating: 1500,
                deviation: 350,
                volatility: 0.06,
                wins: 0,
                losses: 0,
                draws: 0,
                matches: 0
            });
        }
        return standings.get(songId);
    };

    for (const match of normalizeBattleMatches(matches)) {
        const playerA = getPlayer(match.songA);
        const playerB = getPlayer(match.songB);
        const resultA = match.result === "draw" ? 0.5 : match.result === "a" ? 1 : 0;
        const updatedA = updateGlicko2(playerA, playerB, resultA);
        const updatedB = updateGlicko2(playerB, playerA, 1 - resultA);
        Object.assign(playerA, updatedA);
        Object.assign(playerB, updatedB);
        playerA.matches++;
        playerB.matches++;
        if (resultA === 0.5) {
            playerA.draws++;
            playerB.draws++;
        } else if (resultA === 1) {
            playerA.wins++;
            playerB.losses++;
        } else {
            playerA.losses++;
            playerB.wins++;
        }
    }

    return [...standings.values()].sort((left, right) =>
        right.rating - left.rating ||
        left.deviation - right.deviation ||
        left.songId.localeCompare(right.songId)
    );
}

export function parseCsv(text) {
    const rows = [];
    let row = [];
    let field = "";
    let quoted = false;

    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (quoted) {
            if (character === '"' && text[index + 1] === '"') {
                field += '"';
                index++;
            } else if (character === '"') {
                quoted = false;
            } else {
                field += character;
            }
        } else if (character === '"' && field.length === 0) {
            quoted = true;
        } else if (character === ",") {
            row.push(field);
            field = "";
        } else if (character === "\n" || character === "\r") {
            if (character === "\r" && text[index + 1] === "\n") index++;
            row.push(field);
            if (row.some(value => value !== "")) rows.push(row);
            row = [];
            field = "";
        } else {
            field += character;
        }
    }
    if (quoted) throw new Error("CSV tidak valid: ada tanda kutip yang tidak ditutup.");
    row.push(field);
    if (row.some(value => value !== "")) rows.push(row);
    return rows;
}

export function parseRatingCsv(text, criteria) {
    const rows = parseCsv(text);
    if (rows.length < 2) throw new Error("CSV tidak memiliki baris rating untuk diimpor.");
    const headers = rows[0].map(value => value.trim().toLowerCase());
    const column = name => headers.indexOf(name.toLowerCase());
    const titleColumn = column("nama lagu");
    if (titleColumn < 0) throw new Error("CSV harus memiliki kolom Nama lagu.");

    const ratings = {};
    const songs = [];
    for (const row of rows.slice(1)) {
        const cell = index => index >= 0 ? (row[index] || "").trim() : "";
        const title = cell(titleColumn);
        if (!title) continue;
        const artist = cell(column("artis"));
        const youtubeUrl = cell(column("link youtube"));
        const videoId = canonicalYoutubeId(youtubeUrl);
        const rawId = cell(column("id lagu"));
        const suppliedYoutubeId = rawId.startsWith("youtube:")
            ? rawId.slice("youtube:".length).split(":").pop()
            : "";
        const canonicalVideoId = videoId ||
            (/^[\w-]{11}$/.test(suppliedYoutubeId) ? suppliedYoutubeId : null);
        const songId = canonicalVideoId
            ? "youtube:" + canonicalVideoId
            : rawId.length > 0 && rawId.length <= 500 && !/[\u0000-\u001f]/.test(rawId)
                ? rawId
                : "imported:" + encodeURIComponent((artist + "|" + title).toLowerCase());
        const record = {};
        for (const criterion of criteria) {
            const value = cell(column(criterion.name));
            if (!value) continue;
            const score = Number(value);
            if (!Number.isFinite(score) || score < 0 || score > 10) {
                throw new Error("Nilai rating CSV harus berupa angka dari 0 sampai 10.");
            }
            record[criterion.name] = Math.round(score * 10) / 10;
        }
        const status = cell(column("status penilaian")).toLowerCase();
        const grade = cell(column("predikat")).toLowerCase();
        record.rated = status
            ? status !== "belum dinilai"
            : grade
                ? grade !== "belum dinilai"
                : criteria.some(criterion => Number(record[criterion.name]) > 0);
        if (!record.rated) {
            for (const criterion of criteria) delete record[criterion.name];
        }
        record.updatedAt = new Date().toISOString();
        record.scoreTimestamps = Object.fromEntries(
            criteria.filter(criterion =>
                Object.prototype.hasOwnProperty.call(record, criterion.name)
            ).map(criterion => [criterion.name, "0001-01-01T00:00:00.000Z"])
        );
        const existing = ratings[songId];
        ratings[songId] = existing
            ? {
                ...existing,
                ...record,
                rated: existing.rated || record.rated,
                scoreTimestamps: {
                    ...(existing.scoreTimestamps || {}),
                    ...record.scoreTimestamps
                }
            }
            : record;

        if (canonicalVideoId) {
            songs.push({
                id: "youtube:" + canonicalVideoId,
                name: title,
                artist,
                kind: "youtube",
                videoId: canonicalVideoId,
                sourceUrl: "https://www.youtube.com/watch?v=" +
                    encodeURIComponent(canonicalVideoId)
            });
        }
    }
    if (!Object.keys(ratings).length) {
        throw new Error("CSV tidak berisi rating yang dapat diimpor.");
    }
    return {
        snapshot: { schemaVersion: RATING_SCHEMA_VERSION, ratings },
        songs
    };
}
