/**
 * Transcode Session Service
 * 
 * Manages HLS transcoding sessions with segment caching for VOD seeking.
 * Each session transcodes a source URL to HLS segments on disk.
 * 
 * Key features:
 * - Session-based transcoding with unique IDs
 * - HLS segment output for seeking support
 * - Segment caching for fast access
 * - Session persistence for recovery after restart
 * - Automatic cleanup of stale sessions
 */

const { spawn } = require('child_process');
const { hlsInputArgs } = require('./hlsInput');
const filmWindow = require('./filmWindow');
const path = require('path');
const fs = require('fs').promises;
const crypto = require('crypto');
const EventEmitter = require('events');
const hwDetect = require('./hwDetect');
const log = require('../telemetry/logger');
const { transcodeSessions, transcodeStarts } = require('../telemetry/metrics');

// Session storage
const sessions = new Map();

// Cache directory for transcoded segments
const CACHE_DIR = path.join(process.cwd(), 'transcode-cache');

// Session settings
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes idle timeout
// A live input that drops is reconnected, not abandoned. Three tries a
// second apart; a run that held for the settle time starts the count over,
// so an occasional hiccup never exhausts the allowance.
const LIVE_RESTART_ATTEMPTS = 3;
const LIVE_RESTART_DELAY_MS = 1000;
const LIVE_RESTART_SETTLE_MS = 30000;

// How long a segment that has fallen out of the playlist is left alone
// before it is treated as litter. A player holds the playlist it last
// loaded, so a segment can still be asked for shortly after it stopped
// being listed; the live window is six segments of four seconds, so a
// minute is comfortably past anything still in a player's hands.
const ORPHAN_GRACE_MS = 60000;

const SEGMENT_DURATION = 4; // seconds per HLS segment
const STORAGE_CHECK_MS = 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // Check every 5 minutes

/**
 * Generate a unique session ID
 */
function generateSessionId() {
    return crypto.randomBytes(8).toString('hex');
}

/**
 * Ensure cache directory exists
 */
async function ensureCacheDir() {
    try {
        await fs.mkdir(CACHE_DIR, { recursive: true });
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
    }
}

/**
 * TranscodeSession class
 * Manages a single transcoding session from source URL to HLS segments
 */
class TranscodeSession extends EventEmitter {
    constructor(url, options = {}) {
        super();
        this.id = generateSessionId();
        this.url = url;
        this.dir = path.join(CACHE_DIR, this.id);
        this.playlistPath = path.join(this.dir, 'stream.m3u8');
        this.process = null;
        this.segments = new Map(); // segment index -> { ready: boolean, path: string }
        this.status = 'pending'; // pending | starting | running | stopped | error
        this.error = null;
        this.startTime = Date.now();
        this.lastAccess = Date.now();

        // Live restart state. A live input is not a file that ends: when
        // ffmpeg stops on its own the channel has gone quiet, not finished.
        this.stopping = false;      // stop() asked for this exit
        this.retired = false;       // cleanup() did; never come back
        this.restartTimer = null;
        this.restartCount = 0;
        this.processStartedAt = 0;

        // Film window state, see filmWindow.js.
        this.storageTimer = null;
        this.checkingStorage = false;
        this.paused = false;
        this.lastRequested = null;  // index of the last segment asked for
        this.keepFrom = 0;          // everything before it was deleted
        this.options = {
            ffmpegPath: options.ffmpegPath || 'ffmpeg',
            userAgent: options.userAgent || 'Mozilla/5.0',
            seekOffset: options.seekOffset || 0,
            hwEncoder: options.hwEncoder || 'software',
            maxResolution: options.maxResolution || '1080p',
            quality: options.quality || 'medium',
            // Upscaling options
            upscaleEnabled: options.upscaleEnabled || false,
            upscaleMethod: options.upscaleMethod || 'hardware', // 'hardware' or 'software'
            upscaleTarget: options.upscaleTarget || '1080p',
            ...options
        };
    }

    /**
     * Start the transcoding process
     */
    async start() {
        if (this.status === 'running') {
            return;
        }

        this.status = 'starting';
        this.stopping = false;
        this.processStartedAt = Date.now();
        log.info(`[TranscodeSession ${this.id}] Starting session for: ${this.url}`);

        // Create session directory
        try {
            await fs.mkdir(this.dir, { recursive: true });
        } catch (err) {
            this.status = 'error';
            this.error = err.message;
            throw err;
        }

        // Build FFmpeg arguments for HLS output
        const args = this.buildFFmpegArgs();

        log.info(`[TranscodeSession ${this.id}] Command: ${this.options.ffmpegPath} ${args.join(' ')}`);

        try {
            this.process = spawn(this.options.ffmpegPath, args, {
                cwd: this.dir,
                windowsHide: true
            });

            this.status = 'running';
            this.paused = false;
            this.watchStorage();

            // Handle stdout (should be empty for file output)
            this.process.stdout.on('data', (data) => {
                log.info(`[TranscodeSession ${this.id}] stdout: ${data}`);
            });

            // Handle stderr (FFmpeg progress/errors)
            let stderrBuffer = '';
            this.process.stderr.on('data', (data) => {
                stderrBuffer += data.toString();
                // Log periodically to avoid spam
                const lines = stderrBuffer.split('\n');
                if (lines.length > 1) {
                    lines.slice(0, -1).forEach(line => {
                        if (line.trim()) {
                            log.info(`[FFmpeg ${this.id}] ${line}`);
                        }
                    });
                    stderrBuffer = lines[lines.length - 1];
                }
            });

            let processError = false;

            // Handle process exit
            this.process.on('exit', (code) => {
                this.process = null;
                this.unwatchStorage();
                transcodeSessions.add(-1);

                // ffmpeg reports success when a live input simply stops
                // answering: the provider returned 404 on a playlist
                // reload, ffmpeg gave up and exited 0, and the picture
                // froze with nothing left running. For a live channel an
                // exit nobody asked for is a disconnection, not an end.
                if (!this.retired && !this.stopping && this.options.isLive && !processError) {
                    log.warn(`[TranscodeSession ${this.id}] Live input ended by itself`
                        + ` (code ${code}), reconnecting`);
                    this.scheduleLiveRestart();
                } else if (code === 0 || code === null) {
                    log.info(`[TranscodeSession ${this.id}] FFmpeg completed successfully`);
                    this.status = 'stopped';
                } else if (code !== 255) { // 255 is often from SIGKILL
                    log.error(`[TranscodeSession ${this.id}] FFmpeg exited with code ${code}`);
                    this.status = 'error';
                    this.error = `FFmpeg exited with code ${code}`;
                }
                this.emit('exit', code);
            });

            // Handle spawn errors
            this.process.on('error', (err) => {
                processError = true;
                log.error(`[TranscodeSession ${this.id}] FFmpeg error:`, err);
                this.status = 'error';
                this.error = err.message;
                this.emit('error', err);
            });

            // Counted against the process, not the session: a live session
            // spawns ffmpeg again on every reconnection, and counting at
            // the session would leave the gauge climbing for ever.
            transcodeSessions.add(1);
            transcodeStarts.add(1, {
                video_mode: this.options.videoMode || 'encode',
                encoder: this.options.hwEncoder || 'software',
                reason: this.restartCount ? 'restart' : 'initial'
            });

            // Save session metadata
            await this.persist();

        } catch (err) {
            this.status = 'error';
            this.error = err.message;
            throw err;
        }
    }

    watchStorage() {
        this.unwatchStorage();
        this.storageTimer = setInterval(() => {
            this.manageStorage().catch(err =>
                log.error(`[TranscodeSession ${this.id}] Storage check failed:`, err));
        }, STORAGE_CHECK_MS);
        this.storageTimer.unref?.();
    }

    unwatchStorage() {
        clearInterval(this.storageTimer);
        this.storageTimer = null;
    }

    async freeBytes() {
        try {
            const s = await fs.statfs(this.dir);
            return s.bsize * s.bavail;
        } catch {
            return Infinity;
        }
    }

    /**
     * Keep the session within what the disk can hold. Runs every second
     * while ffmpeg does.
     */
    async manageStorage() {
        if (this.checkingStorage || !this.process || this.retired || this.stopping) return;
        this.checkingStorage = true;
        try {
            const freeBytes = await this.freeBytes();
            const playlist = await fs.readFile(this.playlistPath, 'utf8').catch(() => '');
            const decision = filmWindow.plan({
                segments: filmWindow.parseSegments(playlist),
                lastRequested: this.lastRequested,
                freeBytes
            });
            if (!this.process || this.retired || this.stopping) return;

            if (decision.critical) {
                log.error(`[TranscodeSession ${this.id}] Disk nearly full`
                    + ` (${Math.round(freeBytes / 1024 ** 2)} MB left), stopping`);
                this.stop();
                this.status = 'error';
                this.error = 'Disk nearly full';
                return;
            }
            // ffmpeg already keeps a live channel to a sliding window.
            if (this.options.isLive) return;

            if (decision.pause !== null) this.setPaused(decision.pause, decision.low);
            await this.dropWatched(decision.keepFrom);
        } finally {
            this.checkingStorage = false;
        }
    }

    /** Suspend ffmpeg, or let it carry on where it was. */
    setPaused(paused, lowDisk = false) {
        if (paused === this.paused || !this.process) return;
        if (process.platform === 'win32') return;   // no SIGSTOP there
        if (!this.process.kill(paused ? 'SIGSTOP' : 'SIGCONT')) return;
        this.paused = paused;
        if (paused && lowDisk) {
            log.warn(`[TranscodeSession ${this.id}] Low disk space, FFmpeg paused`);
        } else {
            log.debug(`[TranscodeSession ${this.id}] FFmpeg ${paused ? 'paused' : 'resumed'}`);
        }
    }

    async dropWatched(keepFrom) {
        if (keepFrom <= this.keepFrom) return;
        // Moved first, so the playlist stops listing them before they go.
        const from = this.keepFrom;
        this.keepFrom = keepFrom;
        for (let i = from; i < keepFrom; i++) {
            const name = `seg${String(i).padStart(4, '0')}.ts`;
            await fs.rm(path.join(this.dir, name), { force: true });
        }
    }

    /**
     * Bring a live channel back after the input dropped.
     *
     * Three attempts a second apart, and the count resets once a run has
     * held for thirty seconds -- so a provider that hiccups every few
     * hours is reconnected every time, while one that is genuinely down
     * is given up on instead of being hammered.
     */
    scheduleLiveRestart() {
        if (this.retired || this.stopping) return;

        if (Date.now() - this.processStartedAt >= LIVE_RESTART_SETTLE_MS) {
            this.restartCount = 0;
        }
        if (++this.restartCount > LIVE_RESTART_ATTEMPTS) {
            log.error(`[TranscodeSession ${this.id}] Live input dropped`
                + ` ${this.restartCount - 1} times, giving up`);
            this.status = 'error';
            this.error = 'Live input repeatedly disconnected';
            return;
        }

        this.status = 'reconnecting';
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            if (this.retired || this.stopping) return;
            log.info(`[TranscodeSession ${this.id}] Reconnecting`
                + ` (${this.restartCount}/${LIVE_RESTART_ATTEMPTS})`);
            this.start().then(() => {
                // The generation that just died left its segments behind.
                this.pruneOrphanSegments().catch(() => { });
            }).catch(err => {
                this.status = 'error';
                this.error = err.message;
            });
        }, LIVE_RESTART_DELAY_MS);
        this.restartTimer.unref?.();
    }

    /**
     * Delete segments the playlist no longer lists.
     *
     * delete_segments only ever removes what the current ffmpeg wrote.
     * Each reconnection leaves the previous process's segments behind,
     * since the new one inherits the playlist but not the bookkeeping, so
     * a channel that drops often accumulates files nobody will ask for --
     * slowly, and for as long as the session lives.
     *
     * Only what the playlist does not mention is removed, and only once
     * it has sat still for the grace period: a viewer whose player is a
     * playlist behind should not have a segment pulled out from under it.
     */
    async pruneOrphanSegments(graceMs = ORPHAN_GRACE_MS) {
        let playlist;
        try {
            playlist = await fs.readFile(this.playlistPath, 'utf8');
        } catch {
            return 0;   // nothing to judge against; leave every file alone
        }
        const listed = new Set(playlist.split('\n')
            .map(line => line.trim())
            .filter(line => line && !line.startsWith('#')));

        let names;
        try {
            names = await fs.readdir(this.dir);
        } catch {
            return 0;
        }

        const cutoff = Date.now() - graceMs;
        let removed = 0;
        for (const name of names) {
            if (!name.endsWith('.ts') || listed.has(name)) continue;
            const file = path.join(this.dir, name);
            try {
                const stat = await fs.stat(file);
                if (stat.mtimeMs > cutoff) continue;
                await fs.unlink(file);
                removed++;
            } catch {
                // already gone, or never ours to begin with
            }
        }
        if (removed) {
            log.info(`[TranscodeSession ${this.id}] Pruned ${removed}`
                + ` segment(s) the playlist no longer lists`);
        }
        return removed;
    }

    /**
     * Build FFmpeg arguments for HLS output with optional GPU encoding
     */
    buildFFmpegArgs() {
        const segmentPattern = path.join(this.dir, 'seg%04d.m4s');
        const videoMode = this.options.videoMode || 'encode';

        // Resolve 'auto' encoder to detected hardware, fallback to software
        let encoder = this.options.hwEncoder || 'software';
        if (encoder === 'auto') {
            const hwCaps = hwDetect.getCapabilities();
            encoder = hwCaps?.recommended || 'software';
            log.info(`[TranscodeSession ${this.id}] Auto encoder resolved to: ${encoder}`);
        }

        const args = [
            '-hide_banner',
            '-loglevel', 'warning',
            '-user_agent', this.options.userAgent,
        ];

        // Add hardware acceleration input options based on encoder (only if encoding)
        if (videoMode === 'encode') {
            this.addHwAccelInputArgs(args, encoder);
        }

        // Input options (common)
        args.push(
            '-probesize', '5000000',
            '-analyzeduration', '5000000',
            '-fflags', '+genpts+discardcorrupt',
            '-err_detect', 'ignore_err',
            '-reconnect', '1',
            '-reconnect_streamed', '1',
            // Without this ffmpeg treats an HTTP error as final: the
            // provider answered 404 on one playlist reload and ffmpeg
            // exited rather than asking again a moment later.
            '-reconnect_on_http_error', '4xx,5xx',
            '-reconnect_delay_max', '10'
        );

        // Seeking on the input jumps there with a Range request. On the
        // output ffmpeg reads and discards everything before it: 15 GB to
        // resume a 36 GB film an hour in. Copied video can only start on a
        // keyframe, so the audio is told to start there too.
        if (this.options.seekOffset > 0) {
            if (videoMode === 'copy') args.push('-noaccurate_seek');
            args.push('-ss', String(this.options.seekOffset));
        }
        args.push(...hlsInputArgs(this.url), '-i', this.url);

        // Map streams
        args.push('-map', '0:v:0');
        args.push('-map', '0:a:0?');

        // Add video encoder and filters based on selected encoder OR copy
        if (videoMode === 'copy') {
            args.push('-c:v', 'copy');

            // Critical for MKV/MP4 -> TS copy: Convert bitstream from AVCC/HVCC to Annex B
            if (this.options.videoCodec === 'hevc' || this.options.videoCodec === 'h265') {
                args.push('-bsf:v', 'hevc_mp4toannexb');
            } else if (this.options.videoCodec === 'h264' || this.options.videoCodec === 'avc') {
                args.push('-bsf:v', 'h264_mp4toannexb');
            } else {
                // Fallback (e.g. unknown codec), try strict extraction
                args.push('-bsf:v', 'dump_extra');
            }
        } else {
            this.addVideoEncoderArgs(args, encoder);
        }

        // Audio: Apply mix preset
        const audioCodec = this.options.audioCodec?.toLowerCase() || 'unknown';
        const audioChannels = this.options.audioChannels || 0;
        const audioMixPreset = this.options.audioMixPreset || 'auto';
        const isStereoAac = audioCodec.includes('aac') && audioChannels === 2;

        // Define pan filter presets for 5.1 -> Stereo downmix
        const AUDIO_MIX_FILTERS = {
            // ITU-R BS.775 Standard: Mathematically balanced, transparent
            itu: 'pan=stereo|FL=FL+0.707*FC+0.707*BL+0.5*LFE|FR=FR+0.707*FC+0.707*BR+0.5*LFE',
            // Night Mode: Heavy dialogue boost, reduced bass/surrounds for quiet viewing
            night: 'pan=stereo|FL=0.5*FL+1.2*FC+0.3*BL+0.1*LFE|FR=0.5*FR+1.2*FC+0.3*BR+0.1*LFE',
            // Cinematic: Wide soundstage, immersive (original "dialogue boost" mix)
            cinematic: 'pan=stereo|FL=FC+0.80*FL+0.60*BL+0.5*LFE|FR=FC+0.80*FR+0.60*BR+0.5*LFE'
        };

        if (audioMixPreset === 'passthrough') {
            // Passthrough: Always copy audio, no processing
            log.info(`[TranscodeSession ${this.id}] Audio: Passthrough (copy)`);
            args.push('-c:a', 'copy');
        } else if (audioMixPreset === 'auto' && isStereoAac) {
            // Auto + Stereo AAC source: Smart copy
            log.info(`[TranscodeSession ${this.id}] Audio: Auto (Smart Copy) - Source is Stereo AAC`);
            args.push('-c:a', 'copy');
        } else {
            // Transcode to AAC with selected mix preset (default to ITU for 'auto')
            const mixPreset = (audioMixPreset === 'auto') ? 'itu' : audioMixPreset;
            const panFilter = AUDIO_MIX_FILTERS[mixPreset] || AUDIO_MIX_FILTERS.itu;

            log.info(`[TranscodeSession ${this.id}] Audio: ${mixPreset.toUpperCase()} mix (${audioCodec} ${audioChannels}ch -> Stereo AAC)`);
            args.push(
                '-c:a', 'aac',
                '-ar', '48000',
                '-b:a', '192k',
                '-af', `${panFilter},aresample=async=1`
            );
        }

        // HLS output options
        // A live playlist is a sliding window: six segments, with the ones
        // that fall off deleted so an evening's viewing does not fill the
        // disk, and no ENDLIST -- the player has to keep polling across a
        // reconnection rather than decide the channel is over. A film is
        // listed whole, and manageStorage() deletes what was watched.
        const live = !!this.options.isLive;
        // A reconnected ffmpeg is a new timeline: it refetches the channel
        // at whatever the live edge is now and numbers its own timestamps
        // from near zero, while the playlist carries on being appended to.
        // Without a discontinuity tag to say so the player stitches the
        // two together as if they were continuous, and the picture jumps
        // backwards -- which is exactly what the viewer reported after the
        // channel dropped twice. The tag belongs only on a restart: on a
        // first start there is nothing before it to be discontinuous with.
        const resumed = this.restartCount > 0;
        const liveFlags = 'independent_segments+append_list+delete_segments'
            + '+omit_endlist' + (resumed ? '+discont_start' : '');
        args.push(
            '-f', 'hls',
            '-hls_time', String(SEGMENT_DURATION),
            '-hls_list_size', live ? '6' : '0',
            '-hls_flags', live
                ? liveFlags
                : 'independent_segments+append_list',
            '-hls_segment_type', 'mpegts',
            '-hls_segment_filename', path.join(this.dir, 'seg%04d.ts'),
            this.playlistPath
        );

        return args;
    }

    /**
     * Add hardware acceleration input arguments
     */
    addHwAccelInputArgs(args, encoder) {
        switch (encoder) {
            case 'nvenc':
                // NVIDIA CUDA/NVDEC hardware decoding
                args.push(
                    '-hwaccel', 'cuda',
                    '-hwaccel_output_format', 'cuda'
                );
                break;
            case 'vaapi':
                // VAAPI hardware decoding (Linux)
                args.push(
                    '-hwaccel', 'vaapi',
                    '-hwaccel_device', '/dev/dri/renderD128',
                    '-hwaccel_output_format', 'vaapi'
                );
                break;
            case 'qsv':
                // Intel QuickSync hardware decoding
                args.push(
                    '-hwaccel', 'qsv',
                    '-hwaccel_output_format', 'qsv'
                );
                break;
            case 'amf':
                // AMD AMF (no hwaccel input, AMF is encode-only)
                // Decode on CPU, encode on GPU
                break;
            case 'software':
            case 'auto':
            default:
                // No hardware acceleration for input
                break;
        }
    }

    /**
     * Add video encoder arguments based on selected encoder
     */
    addVideoEncoderArgs(args, encoder) {
        const resolution = this.getTargetHeight();
        const quality = this.options.quality || 'medium';

        // Quality presets mapping
        const qualityPresets = {
            'high': { nvenc: 18, vaapi: 18, qsv: 18, amf: 18, software: 18 },
            'medium': { nvenc: 24, vaapi: 24, qsv: 24, amf: 24, software: 23 },
            'low': { nvenc: 30, vaapi: 30, qsv: 30, amf: 30, software: 28 }
        };
        const qp = qualityPresets[quality] || qualityPresets.medium;

        switch (encoder) {
            case 'nvenc':
                this.addNvencEncoderArgs(args, resolution, qp.nvenc);
                break;
            case 'amf':
                this.addAmfEncoderArgs(args, resolution, qp.amf);
                break;
            case 'vaapi':
                this.addVaapiEncoderArgs(args, resolution, qp.vaapi);
                break;
            case 'qsv':
                this.addQsvEncoderArgs(args, resolution, qp.qsv);
                break;
            case 'software':
            case 'auto':
            default:
                this.addSoftwareEncoderArgs(args, resolution, qp.software);
                break;
        }
    }

    /**
     * Get target height based on maxResolution or upscaleTarget setting
     * When upscaling is enabled, uses the upscaleTarget resolution.
     * Otherwise, uses maxResolution to cap the output.
     */
    getTargetHeight() {
        const resolutionMap = {
            '4k': 2160,
            '1080p': 1080,
            '720p': 720,
            '480p': 480
        };

        // When upscaling is enabled, use the upscale target resolution
        if (this.options.upscaleEnabled) {
            const target = resolutionMap[this.options.upscaleTarget] || 1080;
            log.info(`[TranscodeSession ${this.id}] Upscale target height: ${target}p`);
            return target;
        }

        // Otherwise, use max resolution as the cap
        return resolutionMap[this.options.maxResolution] || 1080;
    }

    /**
     * Build scale filter string based on encoder and upscaling settings
     * @param {string} encoder - The encoder being used
     * @param {number} height - Target height
     */
    buildScaleFilter(encoder, height) {
        const useUpscale = this.options.upscaleEnabled;
        const upscaleMethod = this.options.upscaleMethod || 'hardware';

        // maxResolution is a ceiling, not a target. Scaling to it
        // unconditionally turned it into one: with the setting on 4k, a
        // 720p channel was being enlarged to 2160p and handed to libx264,
        // which refused it -- "MB rate (1620000) > level limit" -- and the
        // session died before writing its first segment. This server has
        // no GPU, so real-time 4K was never going to happen either way.
        //
        // Unless upscaling was actually asked for, the height is whichever
        // is smaller: the cap, or what the source already was. Evaluated
        // by ffmpeg, since the source size is not known here.
        const target = useUpscale ? String(height) : `min(${height}\\,ih)`;

        // Log upscaling status
        if (useUpscale) {
            log.info(`[TranscodeSession ${this.id}] Upscaling: ${upscaleMethod} method to ${height}p`);
        }

        // Hardware scaling filters (for both upscale and downscale)
        if (upscaleMethod === 'hardware' || !useUpscale) {
            switch (encoder) {
                case 'nvenc':
                    // NVIDIA CUDA scaling with Lanczos
                    // Force nv12 (8-bit) output to handle 10-bit inputs (fixes "10 bit encode not supported")
                    return `scale_cuda=-2:${target}:interp_algo=lanczos:format=nv12`;
                case 'vaapi':
                    return `scale_vaapi=w=-2:h=${target}:format=nv12`;
                case 'qsv':
                    return `scale_qsv=w=-2:h=${target}:format=nv12`;
                case 'amf':
                    // AMF uses CPU decode, so use software scale
                    return useUpscale ? `scale=-2:${target}:flags=lanczos` : `scale=-2:${target}`;
                case 'software':
                default:
                    return useUpscale ? `scale=-2:${target}:flags=lanczos` : `scale=-2:${target}`;
            }
        }

        // Software Lanczos scaling (high quality, slower)
        return `scale=-2:${target}:flags=lanczos`;
    }

    /**
     * NVIDIA NVENC encoder arguments
     */
    addNvencEncoderArgs(args, height, qp) {
        // Video filter for scaling on GPU
        args.push('-vf', this.buildScaleFilter('nvenc', height));

        // NVENC encoder with quality settings
        // Using portable options that work across FFmpeg builds
        args.push(
            '-c:v', 'h264_nvenc',
            '-preset', 'p4',           // Balanced preset (p1=fastest, p7=best)
            '-rc', 'constqp',          // Constant QP mode
            '-qp', String(qp),
            '-bf', '3'                 // B-frames for better compression
        );
    }

    /**
     * AMD AMF encoder arguments
     */
    addAmfEncoderArgs(args, height, qp) {
        // CPU decoding + software scale + AMF encode
        args.push('-vf', this.buildScaleFilter('amf', height));

        args.push(
            '-c:v', 'h264_amf',
            '-quality', 'quality',     // Quality preset
            '-rc', 'cqp',              // Constant QP
            '-qp_i', String(qp),
            '-qp_p', String(qp + 2),
            '-qp_b', String(qp + 4),
            '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility
        );
    }

    /**
     * VAAPI encoder arguments (Linux)
     */
    addVaapiEncoderArgs(args, height, qp) {
        // VAAPI filter chain:
        // 1. scale_vaapi to resize on GPU
        // 2. Ensure output format is nv12 for maximum encoder compatibility
        // The format is handled automatically when using -hwaccel_output_format vaapi
        args.push('-vf', this.buildScaleFilter('vaapi', height));

        // VAAPI encoder with quality setting
        // Note: -global_quality is the portable way to set quality for VAAPI
        args.push(
            '-c:v', 'h264_vaapi',
            '-profile:v', 'main',      // Use main profile for compatibility
            '-global_quality', String(qp),
            '-bf', '3',
            '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility
        );
    }

    /**
     * Intel QuickSync encoder arguments
     */
    addQsvEncoderArgs(args, height, qp) {
        // Scale on QSV
        args.push('-vf', this.buildScaleFilter('qsv', height));

        args.push(
            '-c:v', 'h264_qsv',
            '-preset', 'medium',
            '-global_quality', String(qp),
            '-look_ahead', '1',
            '-look_ahead_depth', '40',
            '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility
        );
    }

    /**
     * Software encoder arguments (fallback)
     */
    addSoftwareEncoderArgs(args, height, crf) {
        // Software scaling (use Lanczos for upscaling if enabled)
        args.push('-vf', this.buildScaleFilter('software', height));

        args.push(
            '-c:v', 'libx264',
            '-preset', 'veryfast',     // Fast for real-time
            '-crf', String(crf),
            '-profile:v', 'high',
            // No pinned level: x264 works out the lowest one the output
            // actually fits. 4.1 was hardcoded, and 1080p50 does not fit
            // in it, so the encoder rejected streams it could have made.
            '-pix_fmt', 'yuv420p'      // Force 8-bit output for compatibility (fixes 10-bit input errors)
        );
    }

    /**
     * Stop the transcoding process
     */
    stop() {
        this.stopping = true;
        this.unwatchStorage();
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        if (this.process) {
            log.info(`[TranscodeSession ${this.id}] Stopping FFmpeg process`);
            this.process.kill('SIGTERM');
            // A suspended process only sees the SIGTERM once it runs again.
            if (this.paused) this.process.kill('SIGCONT');
            // Force kill after 2 seconds if still running
            setTimeout(() => {
                if (this.process) {
                    this.process.kill('SIGKILL');
                }
            }, 2000);
        }
        this.status = 'stopped';
    }

    /**
     * Update last access time (prevents cleanup)
     */
    touch() {
        this.lastAccess = Date.now();
    }

    /**
     * Check if playlist exists and is ready
     */
    async isPlaylistReady() {
        try {
            await fs.access(this.playlistPath);
            const content = await fs.readFile(this.playlistPath, 'utf8');
            // Check if playlist has at least one segment
            return content.includes('.ts');
        } catch {
            return false;
        }
    }

    /**
     * Wait for playlist to be ready (with timeout)
     */
    async waitForPlaylist(timeoutMs = 10000) {
        const startTime = Date.now();
        while (Date.now() - startTime < timeoutMs) {
            if (await this.isPlaylistReady()) {
                return true;
            }
            await new Promise(resolve => setTimeout(resolve, 200));
        }
        return false;
    }

    /**
     * Get the HLS playlist content
     */
    async getPlaylist() {
        this.touch();
        try {
            const playlist = await fs.readFile(this.playlistPath, 'utf8');
            return filmWindow.trimPlaylist(playlist, this.keepFrom);
        } catch (err) {
            return null;
        }
    }

    /**
     * Get a specific segment
     */
    async getSegment(segmentName) {
        this.touch();
        const segmentPath = path.join(this.dir, segmentName);
        try {
            await fs.access(segmentPath);
            this.lastRequested = filmWindow.segmentIndex(segmentName);
            return segmentPath;
        } catch {
            return null;
        }
    }

    /**
     * Save session metadata to disk for recovery
     */
    async persist() {
        const metadata = {
            id: this.id,
            url: this.url,
            status: this.status,
            startTime: this.startTime,
            lastAccess: this.lastAccess,
            options: this.options,
            seekOffset: this.options.seekOffset
        };
        const metaPath = path.join(this.dir, 'session.json');
        await fs.writeFile(metaPath, JSON.stringify(metadata, null, 2));
    }

    /**
     * Restore a session from disk metadata
     */
    static async restore(sessionDir) {
        const metaPath = path.join(sessionDir, 'session.json');
        try {
            const data = await fs.readFile(metaPath, 'utf8');
            const metadata = JSON.parse(data);
            const session = new TranscodeSession(metadata.url, metadata.options);
            session.id = metadata.id;
            session.dir = sessionDir;
            session.playlistPath = path.join(sessionDir, 'stream.m3u8');
            session.startTime = metadata.startTime;
            session.lastAccess = metadata.lastAccess;
            session.status = 'stopped'; // Not running after restart
            return session;
        } catch (err) {
            log.error(`Failed to restore session from ${sessionDir}:`, err.message);
            return null;
        }
    }

    /**
     * Delete session directory and all segments
     */
    async cleanup() {
        this.retired = true;
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
        this.stop();
        try {
            await fs.rm(this.dir, { recursive: true, force: true });
            log.info(`[TranscodeSession ${this.id}] Cleaned up session directory`);
        } catch (err) {
            log.error(`[TranscodeSession ${this.id}] Failed to cleanup:`, err.message);
        }
    }
}

/**
 * Session Manager
 */

/**
 * Create a new transcode session
 */
async function createSession(url, options = {}) {
    await ensureCacheDir();
    const session = new TranscodeSession(url, options);
    sessions.set(session.id, session);
    return session;
}

/**
 * Get an existing session by ID
 */
function getSession(sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
        session.touch();
    }
    return session;
}

/**
 * Options that are baked into the ffmpeg command, so a session running
 * with different ones is not the session this caller asked for.
 *
 * Matching on the URL alone made reuse silently win every argument. A
 * channel opened by a client that did not send isLive kept its growing
 * playlist for as long as it ran: reopening the app rejoined that same
 * session instead of starting a corrected one, so the fix could not take
 * hold while anyone was watching. The fallback for a channel with no
 * picture had the same hole -- it asks for a lower maxResolution, and a
 * session already running at 1080p would be handed back unchanged.
 */
const REUSE_KEYS = ['isLive', 'seekOffset', 'maxResolution', 'videoMode', 'videoCodec',
                    'audioCodec', 'audioChannels'];

function sameOptions(session, options) {
    return REUSE_KEYS.every(k => {
        const a = session.options[k];
        const b = options[k];
        // undefined and false both mean "not asked for" here, and a
        // caller that omits a key should still join a session started
        // without it.
        return (a === undefined ? null : a) === (b === undefined ? null : b)
            || (!a && !b);
    });
}

/**
 * Get or create a session for a URL (reuses existing if still valid)
 */
async function getOrCreateSession(url, options = {}) {
    // Check for existing session with same URL
    for (const session of sessions.values()) {
        if (session.url === url && session.status === 'running'
            && !session.keepFrom    // its beginning is gone
            && sameOptions(session, options)) {
            session.touch();
            return session;
        }
    }
    // Create new session
    return createSession(url, options);
}

/**
 * Stop and remove a session
 */
async function removeSession(sessionId) {
    const session = sessions.get(sessionId);
    if (session) {
        await session.cleanup();
        sessions.delete(sessionId);
    }
}

/**
 * Cleanup stale sessions (idle for too long), and sweep the litter a live
 * session leaves behind.
 *
 * Pruning at the moment of a reconnection is always a generation behind:
 * the segments the dead process wrote are still listed then, and only
 * become orphans once the new process has pushed them out of the window.
 * A channel watched for hours without dropping again would keep them for
 * ever, so the sweep comes back for them.
 */
async function cleanupStaleSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
        if (now - session.lastAccess > SESSION_TIMEOUT_MS) {
            log.info(`[TranscodeSession] Cleaning up stale session ${id}`);
            await removeSession(id);
        } else if (session.options.isLive && session.status === 'running') {
            await session.pruneOrphanSegments().catch(() => { });
        }
    }
}

/**
 * Recover sessions from disk after server restart
 */
async function recoverSessions() {
    try {
        await fs.access(CACHE_DIR);
        const dirs = await fs.readdir(CACHE_DIR, { withFileTypes: true });

        for (const dirent of dirs) {
            if (dirent.isDirectory()) {
                const sessionDir = path.join(CACHE_DIR, dirent.name);
                const session = await TranscodeSession.restore(sessionDir);
                if (session) {
                    sessions.set(session.id, session);
                    log.info(`[TranscodeSession] Recovered session ${session.id}`);
                }
            }
        }
    } catch (err) {
        // Cache dir doesn't exist yet, that's fine
        if (err.code !== 'ENOENT') {
            log.error('[TranscodeSession] Error recovering sessions:', err.message);
        }
    }
}

/**
 * Start cleanup interval
 */
let cleanupInterval = null;
function startCleanupInterval() {
    if (!cleanupInterval) {
        cleanupInterval = setInterval(cleanupStaleSessions, CLEANUP_INTERVAL_MS);
        cleanupInterval.unref(); // Don't prevent process exit
    }
}

/**
 * Get all active sessions (for debugging/monitoring)
 */
function getAllSessions() {
    return Array.from(sessions.values()).map(s => ({
        id: s.id,
        url: s.url,
        status: s.status,
        startTime: s.startTime,
        lastAccess: s.lastAccess,
        idleMs: Date.now() - s.lastAccess
    }));
}

module.exports = {
    TranscodeSession,
    createSession,
    getSession,
    getOrCreateSession,
    removeSession,
    cleanupStaleSessions,
    sameOptions,
    recoverSessions,
    startCleanupInterval,
    getAllSessions,
    CACHE_DIR,
    SEGMENT_DURATION
};
