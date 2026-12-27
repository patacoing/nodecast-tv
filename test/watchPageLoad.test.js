/**
 * Why a film stopped loading the moment auto transcode was switched on.
 *
 * loadVideo takes a url; the item it belongs to is the one play() stored
 * on the instance. One branch read a bare `content` instead, which threw
 *
 *   ReferenceError: content is not defined
 *     at WatchPage.loadVideo (WatchPage.js:484)
 *
 * with nothing to catch it, so the video element kept an empty src and
 * the viewer got a spinner for ever. It sat there for four months: the
 * branch only runs with autoTranscode on, and it was off, so every test
 * run and every viewing went around it.
 *
 * The method is lifted onto a stand-in and actually run, rather than
 * grepped, so a reference that does not resolve fails the test.
 */
const fs = require('fs');
const path = require('path');
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const SRC = fs.readFileSync(
    path.join(__dirname, '..', 'public', 'js', 'pages', 'WatchPage.js'), 'utf8');

function lift(name) {
    const start = SRC.indexOf(`\n    async ${name}(`);
    assert.notEqual(start, -1, `${name} not found`);
    const end = SRC.indexOf('\n    }', start);
    assert.notEqual(end, -1, `end of ${name} not found`);
    return SRC.slice(start, end + 6);
}

let acts, settings, probeAnswer;

function make(content) {
    const Stub = new Function('API', 'Hls', 'console', 'record', `
        return class Stub {
            ${lift('loadVideo')}
            updateTranscodeStatus(mode, text) { record('status', mode, text); }
            startTranscodeSession(url, opts) {
                record('session', opts);
                return Promise.resolve('/api/transcode/abc/stream.m3u8');
            }
            playHls(url) { record('playHls', url); }
            setVolumeFromStorage() { }
            applyProbeInfo() { }
            stop() { record('stop'); }
            showLoading(on) { record('showLoading', on); }
        };
    `)(
        { settings: { get: () => Promise.resolve(settings) } },
        { isSupported: () => true },
        { log() { }, warn() { }, error() { } },
        (...a) => acts.push(a)
    );
    const s = new Stub();
    s.content = content;
    s.resumeTime = 189;
    s.video = { set src(v) { acts.push(['src', v]); }, play: () => Promise.resolve() };
    return s;
}

beforeEach(() => {
    acts = [];
    probeAnswer = null;
    settings = { autoTranscode: true, upscaleEnabled: false, userAgentPreset: 'chrome' };
    global.fetch = () => Promise.resolve({ json: () => Promise.resolve(probeAnswer) });
});

const did = name => acts.filter(a => a[0] === name);

describe('loading a film with auto transcode on', () => {
    it('calls nothing on itself that this test does not stand in for', () => {
        // Otherwise a helper added to loadVideo later fails every case
        // here with "is not a function", which reads like a broken test
        // rather than a missing stub.
        const body = lift('loadVideo');
        const called = [...new Set([...body.matchAll(/this\.([a-zA-Z_]+)\(/g)]
            .map(m => m[1]))].sort();
        assert.deepEqual(called, ['applyProbeInfo', 'playHls', 'setVolumeFromStorage',
            'showLoading', 'startTranscodeSession', 'stop', 'updateTranscodeStatus']);
    });

    it('reads the codecs the item already carries, without throwing', async () => {
        // The exact shape the catalogue hands over for Spider-Man 3.
        const s = make({
            type: 'movie',
            playback: {
                video: 'h264', audio: 'truehd', audioChannels: 6,
                needsTranscode: true, needsRemux: false, compatible: false
            }
        });
        await s.loadVideo('http://p.tv/movie/u/p/13151.mkv');

        assert.equal(did('session').length, 1, 'a transcode session was asked for');
        assert.equal(did('playHls').length, 1);
        assert.deepEqual(did('src'), [], 'the url was never assigned directly');
    });

    it('copies the video when it is h264, transcoding only the audio', async () => {
        const s = make({
            type: 'movie',
            playback: { video: 'h264', audio: 'truehd', audioChannels: 6, needsTranscode: true }
        });
        await s.loadVideo('http://p.tv/movie/u/p/13151.mkv');
        const [[, opts]] = did('session');
        assert.equal(opts.videoMode, 'copy', 'h264 is passed through, not re-encoded');
        assert.equal(opts.audioCodec, 'truehd');
        assert.equal(opts.audioChannels, 6);
        assert.equal(opts.seekOffset, 189, 'it resumes where the viewer stopped');
    });

    it('falls back to probing when the item carries no codecs', async () => {
        probeAnswer = { video: 'h264', audio: 'eac3', needsTranscode: true };
        const s = make({ type: 'movie' });            // no playback field
        await s.loadVideo('http://p.tv/movie/u/p/1.mkv');
        assert.equal(did('session').length, 1);
    });

    it('survives an item it was given nothing about at all', async () => {
        // play() always sets this.content, but a caller that does not is
        // not a reason to leave the viewer on a spinner.
        probeAnswer = { video: 'h264', audio: 'aac', needsTranscode: false, needsRemux: false };
        const s = make(undefined);
        await s.loadVideo('http://p.tv/movie/u/p/1.mkv');
        assert.ok(did('src').length > 0, 'it played something');
    });
});

/** A session's clock starts at zero wherever in the film it began. */
describe('keeping time across a session', () => {
    const plain = n => {
        const start = SRC.search(new RegExp(`\\n    (async )?${n}\\(.*\\) \\{`));
        assert.notEqual(start, -1, n);
        return SRC.slice(start, SRC.indexOf('\n    }', start) + 6);
    };
    let p, posted, timers;
    beforeEach(() => {
        posted = []; timers = [];
        const Stub = new Function('window', 'console', 'setTimeout', 'clearTimeout', `return class {
            ${['position', 'getEffectiveDuration', 'skip', 'seekTo', 'restartSessionAt', 'saveProgress'].map(plain).join('\n')}
            updateProgress() { } showLoading() { }
            stopTranscodeSession() { this.currentSessionId = null; }
            async startTranscodeSession(u, o) { this.started = o; this.currentSessionId = 'b';
                this.sessionOffset = o.seekOffset; return '/api/transcode/b/stream.m3u8'; }
            playHls(u) { this.played = u; this.video.currentTime = 0; }
        };`)({ API: { request: async (m, u, b) => posted.push(b) } }, { log() { }, warn() { } },
            fn => { timers.push(fn); return timers.length; }, () => { timers = []; });
        p = new Stub();
        Object.assign(p, {
            sessionOffset: 1000, currentSessionId: 'a', probeDuration: 8351, pendingSeek: null,
            sessionOptions: { videoMode: 'copy' }, currentUrl: 'u', content: { id: '1', type: 'movie' },
            video: { currentTime: 400, duration: 580, paused: false,
                seekable: { length: 1, start: () => 100, end: () => 580 } }
        });
    });

    it('saves the position in the film, not in the session', async () => {
        await p.saveProgress();
        assert.equal(posted[0].progress, 1400);
        assert.equal(posted[0].duration, 8351);
    });
    it('seeks within what the server holds', () => {
        p.skip(-10);
        assert.equal(p.video.currentTime, 390);
        assert.equal(timers.length, 0);
    });
    it('starts one session where the viewer ends up, outside it', async () => {
        p.seekTo(5000);
        p.skip(10);
        assert.equal(timers.length, 1);
        await timers[0]();
        assert.equal(p.started.seekOffset, 5010);
        assert.equal(p.started.videoMode, 'copy');
        assert.equal(p.position(), 5010);
    });
});
