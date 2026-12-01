/**
 * 「弾く」画面の計算のテスト: 強さの効き方（lib/velocity-curve.ts）、パソコンのキーの割り当て（lib/pc-keyboard.ts）、
 * 和音の名前（lib/pitch-hints.ts の chordNameOf）、録音（lib/play-take.ts）、ペダルの読み取り（lib/midi-input.ts）、
 * 設定の覚え方（lib/play-mode.ts）。
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { applyVelocityCurve } from '../lib/velocity-curve';
import { PC_BASE_MAX, PC_BASE_MIN, pcKeyAction, pcKeyLabel, shiftPcBase, shiftPcVelocity } from '../lib/pc-keyboard';
import { chordNameOf } from '../lib/pitch-hints';
import { PlayTake, nextTakeName, takeToNotes } from '../lib/play-take';
import { parsePedal } from '../lib/midi-input';
import { followPitch, guessKeyCount, rangeOf } from '../lib/keyboard-range';
import {
    claimPlayViewOpening, closePlayView, isPlayViewOpen, isPlayViewShortcut, openPlayView, readLatencyMode, readPedalInverted,
    readPlaySettings, writePlaySetting,
} from '../lib/play-mode';

const key = (code: string, mods: Partial<KeyboardEvent> = {}) => ({ code, metaKey: false, ctrlKey: false, altKey: false, ...mods });

describe('強さの効き方', () => {
    it('Rust（audio.rs の VelocityCurve）と同じ値になる', () => {
        expect(applyVelocityCurve(64, 'normal')).toBe(64);
        expect(applyVelocityCurve(32, 'light')).toBe(56);
        expect(applyVelocityCurve(64, 'light')).toBe(84);
        expect(applyVelocityCurve(64, 'heavy')).toBe(42);
        expect(applyVelocityCurve(1, 'heavy')).toBe(1);
        for (const curve of ['light', 'normal', 'heavy'] as const) {
            expect(applyVelocityCurve(127, curve)).toBe(127);
            for (let v = 1; v <= 127; v++) {
                const out = applyVelocityCurve(v, curve);
                expect(out).toBeGreaterThanOrEqual(1);
                expect(out).toBeLessThanOrEqual(127);
            }
        }
        // 範囲の外と数でない値は丸める
        expect(applyVelocityCurve(300, 'normal')).toBe(127);
        expect(applyVelocityCurve(Number.NaN, 'normal')).toBe(1);
    });
});

describe('パソコンのキー', () => {
    it('下の段が白鍵・上の段が黒鍵、Z/X でオクターブ、C/V で強さ', () => {
        expect(pcKeyAction(key('KeyA'))).toEqual({ type: 'note', offset: 0 });
        expect(pcKeyAction(key('KeyW'))).toEqual({ type: 'note', offset: 1 });
        expect(pcKeyAction(key('KeyK'))).toEqual({ type: 'note', offset: 12 });
        expect(pcKeyAction(key('Quote'))).toEqual({ type: 'note', offset: 17 });
        expect(pcKeyAction(key('KeyZ'))).toEqual({ type: 'octave', delta: -1 });
        expect(pcKeyAction(key('KeyX'))).toEqual({ type: 'octave', delta: 1 });
        expect(pcKeyAction(key('KeyC'))).toEqual({ type: 'velocity', delta: -1 });
        expect(pcKeyAction(key('KeyV'))).toEqual({ type: 'velocity', delta: 1 });
        expect(pcKeyAction(key('KeyQ'))).toBeNull();
        expect(pcKeyAction(key('Space'))).toBeNull();
    });

    it('修飾キーを押しているときは、鍵盤にしない（⌘S などのショートカットに残す）', () => {
        expect(pcKeyAction(key('KeyS', { metaKey: true }))).toBeNull();
        expect(pcKeyAction(key('KeyA', { ctrlKey: true }))).toBeNull();
        expect(pcKeyAction(key('KeyA', { altKey: true }))).toBeNull();
    });

    it('オクターブと強さは範囲の中に収め、画面の鍵盤にキーの文字を書く', () => {
        expect(shiftPcBase(60, 1)).toBe(72);
        expect(shiftPcBase(PC_BASE_MAX, 1)).toBe(PC_BASE_MAX);
        expect(shiftPcBase(PC_BASE_MIN, -1)).toBe(PC_BASE_MIN);
        expect(shiftPcVelocity(96, 1)).toBe(112);
        expect(shiftPcVelocity(120, 1)).toBe(127);
        expect(shiftPcVelocity(20, -1)).toBe(16);
        expect(pcKeyLabel(60, 60)).toBe('A');
        expect(pcKeyLabel(61, 60)).toBe('W');
        expect(pcKeyLabel(77, 60)).toBe("'");
        expect(pcKeyLabel(78, 60)).toBeNull();
        expect(pcKeyLabel(59, 60)).toBeNull();
    });
});

describe('和音の名前', () => {
    it('表で分かる和音を、いちばん低い音をルートとして読む', () => {
        expect(chordNameOf([60, 64, 67])).toBe('C');
        expect(chordNameOf([57, 60, 64, 67])).toBe('Am7');
        expect(chordNameOf([62, 65, 69, 72])).toBe('Dm7');
        expect(chordNameOf([55, 59, 62, 65])).toBe('G7');
        expect(chordNameOf([60, 63, 66])).toBe('Cdim');
        expect(chordNameOf([60, 65, 67])).toBe('Csus4');
        // オクターブを重ねても同じ
        expect(chordNameOf([48, 60, 64, 67, 72])).toBe('C');
    });

    it('転回形は「ルート/いちばん低い音」、分からない組み合わせと 2 音以下は null', () => {
        expect(chordNameOf([64, 67, 72])).toBe('C/E');
        expect(chordNameOf([60, 64])).toBeNull();
        expect(chordNameOf([60, 61, 62])).toBeNull();
        expect(chordNameOf([])).toBeNull();
    });
});

describe('録音', () => {
    it('最初の鍵を押したときから録り、押している途中の音は止めたときに離したことにする', () => {
        const take = new PlayTake();
        expect(take.started).toBe(false);
        take.noteOff(60, 500); // 録り始める前に離した鍵は無視する
        take.noteOn(60, 90, 1000);
        take.noteOn(64, 70, 1250);
        take.noteOff(60, 1500);
        expect(take.started).toBe(true);
        expect(take.count).toBe(2);
        expect(take.finish(2000)).toEqual([
            { pitch: 60, velocity: 90, startMs: 0, durationMs: 500 },
            { pitch: 64, velocity: 70, startMs: 250, durationMs: 750 },
        ]);
    });

    it('テンポでステップに直し、1/60 ステップに丸めて、再生位置から置く', () => {
        // 120 BPM: 1 ステップ (16 分音符) = 125 ms
        const notes = takeToNotes([
            { pitch: 60, velocity: 90, startMs: 0, durationMs: 500 },
            { pitch: 64, velocity: 70, startMs: 130, durationMs: 1 },
        ], 120, 16);
        expect(notes[0]).toEqual({ note: 'C', octave: 4, step: 16, length: 4, velocity: 90 });
        // 130 ms = 1.04 ステップ → 1/60 の倍数 (1.0333…)。16 分音符には寄せない
        expect(notes[1].step).toBeCloseTo(16 + 62 / 60, 10);
        expect(notes[1].note).toBe('E');
        // とても短い音も、いちばん短い長さで残す
        expect(notes[1].length).toBeCloseTo(1 / 60, 10);
    });

    it('トラックの名前は、使われていない「演奏 N」', () => {
        expect(nextTakeName([])).toBe('演奏 1');
        expect(nextTakeName([{ name: '演奏 1' }, { name: 'Track 2' }])).toBe('演奏 2');
        expect(nextTakeName([{ name: '演奏 2' }])).toBe('演奏 1');
    });
});

describe('ペダルの読み取り', () => {
    it('コントロールチェンジ 64 だけを読み、64 以上を踏んでいるとする（チャンネルは区別しない）', () => {
        expect(parsePedal([0xb0, 64, 127])).toBe(true);
        expect(parsePedal([0xb3, 64, 64])).toBe(true);
        expect(parsePedal([0xb0, 64, 63])).toBe(false);
        expect(parsePedal([0xb0, 1, 127])).toBeNull();
        expect(parsePedal([0x90, 64, 100])).toBeNull();
        expect(parsePedal([0xb0, 64])).toBeNull();
        expect(parsePedal(null)).toBeNull();
    });
});

describe('開閉と設定', () => {
    beforeEach(() => { localStorage.clear(); closePlayView(); });

    it('開いたときの記録は 1 回開くごとに 1 回だけ。⌘K / Ctrl+K がショートカット', () => {
        expect(isPlayViewOpen()).toBe(false);
        openPlayView();
        expect(isPlayViewOpen()).toBe(true);
        expect(claimPlayViewOpening()).toBe(true);
        expect(claimPlayViewOpening()).toBe(false);
        closePlayView();
        openPlayView();
        expect(claimPlayViewOpening()).toBe(true);
        const k = { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false };
        expect(isPlayViewShortcut(k)).toBe(true);
        expect(isPlayViewShortcut({ ...k, metaKey: false, ctrlKey: true })).toBe(true);
        expect(isPlayViewShortcut({ ...k, shiftKey: true })).toBe(false);
        expect(isPlayViewShortcut({ ...k, metaKey: false })).toBe(false);
    });

    it('覚えていなければ既定、覚えた値は読み直せる、読めない値は既定に戻す', () => {
        expect(readPlaySettings()).toEqual({
            instrumentId: 'salamander', followTrack: false, velocityCurve: 'normal', pedalInverted: false, volume: 1, latency: 'normal',
            keyCount: 'auto',
        });
        writePlaySetting('instrumentId', 'game-drums');
        writePlaySetting('followTrack', true);
        writePlaySetting('velocityCurve', 'light');
        writePlaySetting('pedalInverted', true);
        writePlaySetting('volume', 0.5);
        writePlaySetting('latency', 'short');
        writePlaySetting('keyCount', 25);
        expect(readPlaySettings()).toEqual({
            instrumentId: 'game-drums', followTrack: true, velocityCurve: 'light', pedalInverted: true, volume: 0.5, latency: 'short',
            keyCount: 25,
        });
        expect(readLatencyMode()).toBe('short');
        expect(readPedalInverted()).toBe(true);
        localStorage.setItem('bunri-play-velocity-curve', 'hard');
        localStorage.setItem('bunri-audio-latency', 'fast');
        localStorage.setItem('bunri-play-volume', '99');
        localStorage.setItem('bunri-play-key-count', '26');
        const read = readPlaySettings();
        expect([read.velocityCurve, read.latency, read.volume, read.keyCount]).toEqual(['normal', 'normal', 1.5, 'auto']);
    });
});

describe('画面の鍵盤の範囲', () => {
    it('機器の名前に入っている鍵盤の数を拾う（数字の続きの一部は拾わない）', () => {
        expect(guessKeyCount(['SMK25'])).toBe(25);
        expect(guessKeyCount(['SMK-25 MIDI 1'])).toBe(25);
        expect(guessKeyCount(['KeyLab Essential 49'])).toBe(49);
        expect(guessKeyCount(['Digital Piano 88 Keys', 'nanoKEY2'])).toBe(88);
        expect(guessKeyCount(['E2E Keys'])).toBeNull();
        expect(guessKeyCount(['MIDI 2025'])).toBeNull();
        expect(guessKeyCount(['Port 26'])).toBeNull();
        expect(guessKeyCount([])).toBeNull();
    });

    it('鍵盤の数ごとの範囲と、範囲の外を弾いたらオクターブ単位でずらす', () => {
        expect(rangeOf(25)).toEqual({ lowest: 48, highest: 72 });
        expect(rangeOf(61)).toEqual({ lowest: 36, highest: 96 });
        expect(rangeOf(88)).toEqual({ lowest: 21, highest: 108 });
        const small = rangeOf(25);
        expect(followPitch(small, 60)).toBe(small);
        expect(followPitch(small, 84)).toEqual({ lowest: 60, highest: 84 });
        expect(followPitch(small, 85)).toEqual({ lowest: 72, highest: 96 });
        expect(followPitch(small, 40)).toEqual({ lowest: 36, highest: 60 });
        // MIDI の範囲 (0〜127) からは、はみ出さない (はみ出す手前まで、ずらす)
        expect(followPitch(rangeOf(88), 127)).toEqual({ lowest: 33, highest: 120 });
        expect(followPitch(small, 0)).toEqual({ lowest: 0, highest: 24 });
    });
});
