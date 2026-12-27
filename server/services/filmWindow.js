/**
 * How much of a film is kept on disk while it is being watched.
 *
 * ffmpeg copies a film far faster than anyone watches it, and nothing used
 * to be deleted: a 36 GB remux was filling a disk with 3 GB left at 21 MB/s.
 * So ffmpeg is paused once it is far enough ahead of the viewer, and what
 * was watched a while ago is deleted.
 */
const path = require('path');

const AHEAD_PAUSE_S = 180;
const AHEAD_RESUME_S = 90;
const BEHIND_KEEP_S = 300;
// Under pressure, less of the past is worth keeping.
const BEHIND_KEEP_LOW_DISK_S = 60;

// Below the first, films stop being written until space comes back. Below
// the second, every conversion is stopped, live channels included.
const DISK_LOW_BYTES = 1024 ** 3;
const DISK_CRITICAL_BYTES = 512 * 1024 ** 2;

const segmentIndex = name => {
    const m = /(\d+)\.ts$/.exec(name || '');
    return m ? parseInt(m[1], 10) : null;
};

/** The segments a playlist lists, with their durations. */
function parseSegments(playlist) {
    const out = [];
    let duration = 0;
    for (const raw of String(playlist || '').split('\n')) {
        const line = raw.trim();
        if (line.startsWith('#EXTINF:')) {
            duration = parseFloat(line.slice(8)) || 0;
        } else if (line && !line.startsWith('#')) {
            const index = segmentIndex(line);
            if (index !== null) out.push({ index, name: path.basename(line), duration });
        }
    }
    return out;
}

/**
 * What to do now, given what is listed and the last segment asked for.
 *
 * `pause` is true or false, or null to leave ffmpeg as it is: the gap
 * between the two thresholds keeps it from being toggled every second.
 */
function plan({ segments, lastRequested, freeBytes }) {
    const low = freeBytes < DISK_LOW_BYTES;
    const keep = low ? BEHIND_KEEP_LOW_DISK_S : BEHIND_KEEP_S;

    let ahead = 0;
    let behind = 0;
    let keepFrom = 0;
    for (let i = segments.length - 1; i >= 0; i--) {
        const s = segments[i];
        if (lastRequested === null || s.index > lastRequested) {
            ahead += s.duration;
        } else {
            if (behind > keep) {
                keepFrom = s.index + 1;
                break;
            }
            behind += s.duration;
        }
    }

    let pause = null;
    if (low || ahead >= AHEAD_PAUSE_S) pause = true;
    else if (ahead <= AHEAD_RESUME_S) pause = false;

    return { ahead, keepFrom, pause, low, critical: freeBytes < DISK_CRITICAL_BYTES };
}

/**
 * The playlist without the segments that were deleted.
 *
 * ffmpeg rewrites the whole list each time and knows nothing of what was
 * removed. The media sequence moves with it, which is how a player keeps
 * its place when the front of a list disappears.
 */
function trimPlaylist(playlist, keepFrom) {
    if (!keepFrom) return playlist;
    const head = [];
    const body = [];
    let pending = [];
    let inBody = false;
    let discontinuities = 0;

    for (const line of playlist.split('\n')) {
        const t = line.trim();
        if (!inBody && (t.startsWith('#EXTINF:') || t === '#EXT-X-DISCONTINUITY')) inBody = true;
        if (!inBody) {
            head.push(line);
        } else if (t && !t.startsWith('#')) {
            if (segmentIndex(t) >= keepFrom) body.push(...pending, line);
            else discontinuities += pending.filter(l => l.trim() === '#EXT-X-DISCONTINUITY').length;
            pending = [];
        } else {
            pending.push(line);
        }
    }

    const header = head.map(l => l.startsWith('#EXT-X-MEDIA-SEQUENCE:')
        ? `#EXT-X-MEDIA-SEQUENCE:${keepFrom}` : l);
    if (discontinuities) header.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${discontinuities}`);
    return [...header, ...body, ...pending].join('\n');
}

module.exports = {
    parseSegments, plan, trimPlaylist, segmentIndex,
    AHEAD_PAUSE_S, AHEAD_RESUME_S, BEHIND_KEEP_S, BEHIND_KEEP_LOW_DISK_S,
    DISK_LOW_BYTES, DISK_CRITICAL_BYTES
};
