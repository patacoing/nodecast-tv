/**
 * Keeping a film within the disk: ffmpeg paused when far enough ahead,
 * what was watched deleted, and everything stopped if the disk runs out.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fw = require('../server/services/filmWindow');
const ts = require('../server/services/transcodeSession');

const name = i => `seg${String(i).padStart(4, '0')}.ts`;
const list = n => ['#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-TARGETDURATION:4',
    '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-DISCONTINUITY',
    ...Array.from({ length: n }, (_, i) => `#EXTINF:4.000000,\n${name(i)}`), ''].join('\n');
const plan = (n, lastRequested, freeBytes = Infinity) =>
    fw.plan({ segments: fw.parseSegments(list(n)), lastRequested, freeBytes });

describe('deciding what to do', () => {
    it('pauses three minutes ahead, resumes at ninety seconds, holds between', () => {
        assert.equal(plan(46, 0).pause, true);
        assert.equal(plan(35, 0).pause, null);
        assert.equal(plan(20, 0).pause, false);
    });
    it('pauses a session nobody has started watching, deleting nothing', () => {
        const d = plan(100, null);
        assert.equal(d.pause, true);
        assert.equal(d.keepFrom, 0);
    });
    it('keeps at least five minutes behind the viewer', () => {
        assert.equal(plan(300, 60).keepFrom, 0);
        const d = plan(300, 200);
        assert.ok((200 - d.keepFrom + 1) * 4 >= fw.BEHIND_KEEP_S);
        assert.ok(d.keepFrom > 0);
    });
    it('holds films and keeps less when space is low', () => {
        const d = plan(210, 200, fw.DISK_LOW_BYTES - 1);
        assert.equal(d.pause, true);
        assert.equal(d.critical, false);
        assert.ok(d.keepFrom > plan(210, 200).keepFrom);
        assert.equal(plan(1, 0, fw.DISK_CRITICAL_BYTES - 1).critical, true);
    });
});

describe('the playlist once its beginning is gone', () => {
    it('drops what was deleted and moves the sequence with it', () => {
        const out = fw.trimPlaylist(list(10), 4);
        assert.deepEqual(fw.parseSegments(out).map(s => s.index), [4, 5, 6, 7, 8, 9]);
        assert.match(out, /MEDIA-SEQUENCE:4\n/);
        assert.match(out, /DISCONTINUITY-SEQUENCE:1\n/);
    });
    it('keeps the end marker, and is untouched when nothing went', () => {
        assert.match(fw.trimPlaylist(list(5) + '#EXT-X-ENDLIST\n', 2), /ENDLIST/);
        assert.equal(fw.trimPlaylist(list(5), 0), list(5));
    });
});

describe('a session managing its own storage', () => {
    let s, signals;
    beforeEach(() => {
        s = new ts.TranscodeSession('http://p/movie/u/p/1.mkv', { videoMode: 'copy' });
        s.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'film-'));
        s.playlistPath = path.join(s.dir, 'stream.m3u8');
        signals = [];
        s.process = { kill: x => { signals.push(x); return true; } };
        s.freeBytes = async () => Infinity;
        fs.writeFileSync(s.playlistPath, list(300));
        for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(s.dir, name(i)), 'x');
    });
    afterEach(() => { s.process = null; fs.rmSync(s.dir, { recursive: true, force: true }); });

    it('pauses once, then resumes when the viewer catches up', async () => {
        await s.getSegment(name(0));
        await s.manageStorage();
        await s.manageStorage();
        assert.deepEqual(signals, ['SIGSTOP']);
        await s.getSegment(name(290));
        await s.manageStorage();
        assert.deepEqual(signals, ['SIGSTOP', 'SIGCONT']);
    });
    it('deletes what was watched and never lists a missing file', async () => {
        await s.getSegment(name(200));
        await s.manageStorage();
        assert.ok(!fs.existsSync(path.join(s.dir, name(0))));
        const listed = fw.parseSegments(await s.getPlaylist());
        assert.ok(listed.length < 300);
        for (const seg of listed) assert.ok(fs.existsSync(path.join(s.dir, seg.name)));
    });
    it('leaves a live channel alone unless the disk is nearly full', async () => {
        s.options.isLive = true;
        await s.manageStorage();
        assert.deepEqual(signals, []);
        s.freeBytes = async () => 1;
        await s.manageStorage();
        assert.equal(signals[0], 'SIGTERM');
        assert.equal(s.status, 'error');
    });
    it('wakes a paused ffmpeg so it can be stopped', () => {
        s.setPaused(true);
        s.stop();
        assert.deepEqual(signals, ['SIGSTOP', 'SIGTERM', 'SIGCONT']);
    });
    it('seeks on the input, before anything is downloaded', () => {
        s.options.seekOffset = 3600;
        const a = s.buildFFmpegArgs();
        assert.ok(a.indexOf('-ss') < a.indexOf('-i'));
        assert.ok(a.includes('-noaccurate_seek'));
    });
    it('is not joined for a start from a different place', () => {
        assert.equal(ts.sameOptions({ options: { seekOffset: 189 } }, { seekOffset: 0 }), false);
        assert.equal(ts.sameOptions({ options: { seekOffset: 0 } }, {}), true);
    });
});
