/**
 * MIDI キーボード入力のテスト: メッセージの読み取り、録り方、入力元、操作バー。
 * @vitest-environment jsdom
 */
import { useEffect } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import * as matchers from '@testing-library/jest-dom/matchers';

expect.extend(matchers);

class MockParam { value = 0; setValueAtTime() {} linearRampToValueAtTime() {} exponentialRampToValueAtTime() {} }
class MockGainNode { gain = new MockParam(); connect() { return this; } disconnect() {} }
const oscillators: { freq: number; started: boolean; stopped: boolean }[] = [];
class MockAudioContext {
    currentTime = 0;
    destination = {};
    createGain() { return new MockGainNode() as unknown as GainNode; }
    createStereoPanner() { return { pan: { value: 0 }, connect() { return this; }, disconnect() {} } as unknown as StereoPannerNode; }
    createOscillator() {
        const record = { freq: 0, started: false, stopped: false };
        oscillators.push(record);
        return {
            type: 'sine',
            frequency: { get value() { return record.freq; }, set value(v: number) { record.freq = v; } },
            connect() {}, start() { record.started = true; }, stop() { record.stopped = true; },
        } as unknown as OscillatorNode;
    }
}
// @ts-expect-error AudioContext モック
globalThis.AudioContext = MockAudioContext;

const { parseMidiMessage, pitchToNote, cursorLabel, MidiNoteRecorder, pickMidiSource } = await import('../lib/midi-input');
const { realtimeQuantum, snapGrid, stepCell } = await import('../lib/snap');
const { noteLevel, cloneNote, DEFAULT_VELOCITY } = await import('../lib/engine');
type PianoNote = import('../lib/engine').PianoNote;
const { DawProvider, useDaw } = await import('../lib/store');
const engine = (await import('../lib/engine')).default;
const MidiInputBar = (await import('../components/MidiInputBar')).default;
const StatusBar = (await import('../components/StatusBar')).default;
const { PracticeProvider, PracticeControls } = await import('../components/PracticeView');

const on = (pitch: number, velocity = 100) => ({ type: 'on' as const, pitch, velocity });
const off = (pitch: number) => ({ type: 'off' as const, pitch, velocity: 0 });

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (globalThis as { __TAURI__?: unknown }).__TAURI__;
    delete (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess;
});

describe('parseMidiMessage', () => {
    it('押した・離したを読む', () => {
        expect(parseMidiMessage([0x90, 60, 100])).toEqual({ type: 'on', pitch: 60, velocity: 100 });
        expect(parseMidiMessage([0x80, 60, 64])).toEqual({ type: 'off', pitch: 60, velocity: 0 });
    });
    it('強さ 0 の「押した」は「離した」', () => {
        expect(parseMidiMessage([0x90, 60, 0])).toEqual({ type: 'off', pitch: 60, velocity: 0 });
    });
    it('チャンネルは区別しない', () => {
        expect(parseMidiMessage(new Uint8Array([0x93, 64, 80]))).toEqual({ type: 'on', pitch: 64, velocity: 80 });
        expect(parseMidiMessage([0x8f, 64, 0])?.type).toBe('off');
    });
    it('それ以外のメッセージや短いものは無視する', () => {
        expect(parseMidiMessage([0xb0, 64, 127])).toBeNull();   // ペダル
        expect(parseMidiMessage([0xe0, 0, 64])).toBeNull();     // ピッチベンド
        expect(parseMidiMessage([0xf8])).toBeNull();            // クロック
        expect(parseMidiMessage([0x90, 60])).toBeNull();
        expect(parseMidiMessage(null)).toBeNull();
    });
});

describe('pitchToNote / cursorLabel', () => {
    it('60 は C4、69 は A4', () => {
        expect(pitchToNote(60)).toEqual({ note: 'C', octave: 4 });
        expect(pitchToNote(69)).toEqual({ note: 'A', octave: 4 });
        expect(pitchToNote(37)).toEqual({ note: 'C#', octave: 2 });
        expect(pitchToNote(0)).toEqual({ note: 'C', octave: -1 });
    });
    it('ステップ位置を小節と拍で言う', () => {
        expect(cursorLabel(0, 4)).toBe('1 小節 1 拍');
        expect(cursorLabel(24, 4)).toBe('2 小節 3 拍');
        expect(cursorLabel(12, 3)).toBe('2 小節 1 拍');
    });
});

function makeRecorder(position: () => number | null = () => null) {
    const notes: PianoNote[] = [];
    const recorder = new MidiNoteRecorder({ position, addNote: (n) => notes.push(n), totalSteps: 32, minOctave: 2, maxOctave: 7 });
    return { recorder, notes };
}

describe('MidiNoteRecorder — ステップ入力', () => {
    it('弾くたびにカーソルの位置へ置き、離すと進む', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        expect(recorder.handle(on(60))).toEqual({ kind: 'added', note: { note: 'C', octave: 4, step: 0, length: 4, velocity: 100 } });
        recorder.handle(off(60));
        recorder.handle(on(64)); recorder.handle(off(64));
        expect(notes.map((n) => [n.note, n.step])).toEqual([['C', 0], ['E', 4]]);
        expect(recorder.cursor).toBe(8);
    });

    it('同時に押した鍵盤は和音として同じ位置に入る', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        recorder.handle(on(60)); recorder.handle(on(64)); recorder.handle(on(67));
        recorder.handle(off(60)); recorder.handle(off(64));
        expect(recorder.cursor).toBe(0);            // まだ 1 つ押している
        recorder.handle(off(67));
        expect(recorder.cursor).toBe(4);
        expect(notes.map((n) => n.step)).toEqual([0, 0, 0]);
    });

    it('ノートの長さを変えると、置く長さも進む幅も変わる', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        recorder.stepLength = 2;
        recorder.handle(on(60)); recorder.handle(off(60));
        expect(notes[0].length).toBe(2);
        expect(recorder.cursor).toBe(2);
    });

    it('ピアノロールの音域の外は置かず、カーソルも進めない', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        expect(recorder.handle(on(24))).toEqual({ kind: 'skipped', reason: 'range' });   // C1
        recorder.handle(off(24));
        expect(recorder.handle(on(96))).toEqual({ kind: 'skipped', reason: 'range' });   // C7
        recorder.handle(off(96));
        expect(notes).toEqual([]);
        expect(recorder.cursor).toBe(0);
    });

    it('末尾を越える位置には置かない', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        recorder.cursor = 30;
        expect(recorder.handle(on(60))).toEqual({ kind: 'skipped', reason: 'end' });
        expect(notes).toEqual([]);
    });
});

describe('MidiNoteRecorder — リアルタイム録音', () => {
    it('押した位置から離した位置までを、16 分音符に丸めて置く', () => {
        let now: number | null = 3.8;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        expect(recorder.handle(on(60))).toEqual({ kind: 'ignored' });
        now = 7.6;
        expect(recorder.handle(off(60))).toEqual({ kind: 'added', note: { note: 'C', octave: 4, step: 4, length: 4, velocity: 100 } });
        expect(notes).toHaveLength(1);
    });

    it('短く弾いても長さは最低 1', () => {
        let now: number | null = 8.1;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(62)); now = 8.2; recorder.handle(off(62));
        expect(notes[0]).toEqual({ note: 'D', octave: 4, step: 8, length: 1, velocity: 100 });
    });

    it('重なって弾いた音は、それぞれの位置と長さで入る', () => {
        let now: number | null = 0;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(60)); now = 2; recorder.handle(on(64)); now = 4; recorder.handle(off(60)); now = 8; recorder.handle(off(64));
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 0, length: 4, velocity: 100 }, { note: 'E', octave: 4, step: 2, length: 6, velocity: 100 }]);
    });

    it('再生していないときは録らない', () => {
        const { recorder, notes } = makeRecorder(() => null);
        recorder.setMode('realtime');
        expect(recorder.handle(on(60))).toEqual({ kind: 'skipped', reason: 'stopped' });
        expect(recorder.handle(off(60))).toEqual({ kind: 'ignored' });
        expect(notes).toEqual([]);
    });

    it('離す前に再生が止まったら、最短の長さで置く', () => {
        let now: number | null = 4;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(60)); now = null; recorder.handle(off(60));
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 4, length: 1, velocity: 100 }]);
    });

    it('末尾を越える長さは、末尾までに切る', () => {
        let now: number | null = 30;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(60)); now = 40; recorder.handle(off(60));
        expect(notes[0]).toEqual({ note: 'C', octave: 4, step: 30, length: 2, velocity: 100 });
    });
});

describe('MidiNoteRecorder — 選んだ刻み（三連・32 分・スウィング）', () => {
    /** 刻みを渡した録る部品（`cell` はステップ入力の 1 歩、`quantum` はリアルタイム録音でそろえる間隔）。 */
    function withSnap(id: Parameters<typeof snapGrid>[0], swing = 0.5, position: () => number | null = () => null, bounds?: { start: number; end: number }) {
        const notes: PianoNote[] = [];
        const grid = snapGrid(id, swing);
        const recorder = new MidiNoteRecorder({
            position, addNote: (n) => notes.push(n), totalSteps: 32, minOctave: 2, maxOctave: 7,
            cell: (cursor) => stepCell(grid, cursor), quantum: () => realtimeQuantum(id), bounds: bounds ? () => bounds : undefined,
        });
        return { recorder, notes };
    }

    it('ステップ入力: 8 分の三連なら、三連の位置を 1 つずつ進む（3 つで 1 拍）', () => {
        const { recorder, notes } = withSnap('1/8T');
        recorder.setMode('step');
        for (const pitch of [60, 62, 64, 65]) { recorder.handle(on(pitch)); recorder.handle(off(pitch)); }
        expect(notes.map((n) => [n.step, n.length])).toEqual([[0, 4 / 3], [4 / 3, 4 / 3], [8 / 3, 4 / 3], [4, 4 / 3]]);
        expect(recorder.cursor).toBe(16 / 3);
        // 決めた長さ (stepLength) は、刻みに従うあいだは使わない
        expect(recorder.stepLength).toBe(4);
    });

    it('ステップ入力: 和音は同じ位置に入り、全部離すと、刻み 1 つぶんだけ進む', () => {
        const { recorder, notes } = withSnap('1/32');
        recorder.setMode('step');
        recorder.handle(on(60)); recorder.handle(on(64)); recorder.handle(off(60)); recorder.handle(off(64));
        recorder.handle(on(67)); recorder.handle(off(67));
        expect(notes.map((n) => [n.step, n.length])).toEqual([[0, 0.5], [0, 0.5], [0.5, 0.5]]);
        expect(recorder.cursor).toBe(1);
    });

    it('ステップ入力: スウィングなら、ずらした位置を進む（表は長く、裏は短い）', () => {
        const { recorder, notes } = withSnap('1/8', 2 / 3);
        recorder.setMode('step');
        for (const pitch of [60, 62, 64]) { recorder.handle(on(pitch)); recorder.handle(off(pitch)); }
        expect(notes.map((n) => [n.step, n.length])).toEqual([[0, 8 / 3], [8 / 3, 4 / 3], [4, 8 / 3]]);
    });

    it('ステップ入力: 区間の終わりを越える 1 歩は置かない。区間の外のカーソルは、区間の頭から', () => {
        const { recorder, notes } = withSnap('1/8T', 0.5, () => null, { start: 16, end: 19 });
        recorder.setMode('step');
        for (const pitch of [60, 62]) { recorder.handle(on(pitch)); recorder.handle(off(pitch)); }
        expect(notes.map((n) => n.step)).toEqual([16, 52 / 3]);
        // 3 つ目 (18.67 から 20 まで) は、区間の終わり (19) を越えるので置かない
        expect(recorder.handle(on(64))).toEqual({ kind: 'skipped', reason: 'end' });
        expect(notes).toHaveLength(2);
    });

    it('ステップ入力: 区間をちょうど埋めたら、次は区間の頭に戻る（これまでと同じ）', () => {
        const { recorder, notes } = withSnap('1/8T', 0.5, () => null, { start: 16, end: 20 });
        recorder.setMode('step');
        for (const pitch of [60, 62, 64, 65]) { recorder.handle(on(pitch)); recorder.handle(off(pitch)); }
        expect(notes.map((n) => n.step)).toEqual([16, 52 / 3, 56 / 3, 16]);
    });

    it('リアルタイム録音: 8 分の三連なら、三連の位置と長さにそろえる', () => {
        let now: number | null = 1.2;
        const { recorder, notes } = withSnap('1/8T', 0.5, () => now);
        recorder.setMode('realtime');
        recorder.handle(on(60)); now = 2.7; recorder.handle(off(60));     // 1.2 → 1.33、長さ 1.5 → 1.33
        recorder.handle(on(62)); now = 2.75; recorder.handle(off(62));    // 2.7 → 2.67、短く弾いても三連 1 つぶん
        expect(notes).toEqual([
            { note: 'C', octave: 4, step: 4 / 3, length: 4 / 3, velocity: 100 },
            { note: 'D', octave: 4, step: 8 / 3, length: 4 / 3, velocity: 100 },
        ]);
    });

    it('リアルタイム録音: 32 分なら 0.5 ステップに、4 分・8 分・16 分なら、これまでどおり 16 分音符にそろえる', () => {
        const record = (id: Parameters<typeof snapGrid>[0], swing = 0.5) => {
            let now: number | null = 2.4;
            const { recorder, notes } = withSnap(id, swing, () => now);
            recorder.setMode('realtime');
            recorder.handle(on(60)); now = 3.1; recorder.handle(off(60));
            return [notes[0].step, notes[0].length];
        };
        expect(record('1/32')).toEqual([2.5, 0.5]);
        expect(record('1/16T')).toEqual([8 / 3, 2 / 3]);
        expect(record('1/4')).toEqual([2, 1]);
        expect(record('1/8')).toEqual([2, 1]);
        expect(record('1/16')).toEqual([2, 1]);
        // スウィングを選んでいても、リアルタイム録音は 16 分音符にそろえる（ずらした位置に録るなら、三連の刻みを選ぶ）
        expect(record('1/8', 2 / 3)).toEqual([2, 1]);
    });

    it('置いたノートの位置と長さは、1/60 ステップの倍数（端数の付いた値を置かない）', () => {
        let now: number | null = 0.1 + 0.2;   // 0.30000000000000004
        const { recorder, notes } = withSnap('1/16T', 0.5, () => now);
        recorder.setMode('realtime');
        recorder.handle(on(60)); now = 0.1 + 0.2 + 2; recorder.handle(off(60));
        for (const n of notes) {
            expect(Math.round(n.step * 60) / 60).toBe(n.step);
            expect(Math.round(n.length * 60) / 60).toBe(n.length);
        }
        expect(notes[0]).toMatchObject({ step: 0, length: 2 });
    });
});

describe('MidiNoteRecorder — 強さ', () => {
    it('ステップ入力は、押した強さをノートに残す', () => {
        const { recorder, notes } = makeRecorder();
        recorder.setMode('step');
        recorder.handle(on(60, 37)); recorder.handle(on(64, 120));
        expect(notes.map((n) => n.velocity)).toEqual([37, 120]);
    });

    it('リアルタイム録音は、押したときの強さを残す (離すときの強さではない)', () => {
        let now: number | null = 0;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(60, 45));
        now = 4;
        recorder.handle({ type: 'off', pitch: 60, velocity: 0 });
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 0, length: 4, velocity: 45 }]);
    });
});

describe('ノートの強さと音量', () => {
    it('強さを持たないノートと、既定の強さ (96) のノートは、これまでと同じ音量', () => {
        expect(DEFAULT_VELOCITY).toBe(96);
        expect(noteLevel()).toBeCloseTo(0.25);
        expect(noteLevel(96)).toBeCloseTo(0.25);
    });

    it('強いほど大きく、弱いほど小さい。弱すぎて聞こえなくならないよう、下は止める', () => {
        expect(noteLevel(127)).toBeCloseTo(0.25 * 127 / 96);
        expect(noteLevel(48)).toBeCloseTo(0.125);
        expect(noteLevel(1)).toBeCloseTo(0.05);
        // 範囲の外や、数でない値は、範囲に収める・既定の強さにする
        expect(noteLevel(500)).toBeCloseTo(noteLevel(127));
        expect(noteLevel(Number.NaN)).toBeCloseTo(0.25);
    });

    it('ノートを写すとき、強さは持っているときだけ写す', () => {
        expect(cloneNote({ note: 'C', octave: 4, step: 0, length: 4 })).toEqual({ note: 'C', octave: 4, step: 0, length: 4 });
        expect('velocity' in cloneNote({ note: 'C', octave: 4, step: 0, length: 4 })).toBe(false);
        expect(cloneNote({ note: 'C', octave: 4, step: 0, length: 4, velocity: 70 })).toEqual({ note: 'C', octave: 4, step: 0, length: 4, velocity: 70 });
    });
});

describe('録音前のカウント (再生エンジン)', () => {
    const ctx = () => engine.ctx as unknown as { currentTime: number };
    beforeEach(() => { oscillators.length = 0; engine.init(); engine.stop(); ctx().currentTime = 10; engine.bpm = 120; engine.countInBeats = 0; });
    afterEach(() => { engine.stop(); engine.countInBeats = 0; ctx().currentTime = 0; });

    it('拍数ぶんのクリックを鳴らし、曲はそのあとから進む', () => {
        engine.countInBeats = 4;
        engine.play();
        // クリックが 4 つ (最初だけ高い音)
        expect(oscillators.map((o) => o.freq)).toEqual([1500, 1000, 1000, 1000]);
        // カウントの間: 再生中だが、位置は進まず、録る位置は無い
        expect(engine.isPlaying).toBe(true);
        expect(engine.isCountingIn()).toBe(true);
        ctx().currentTime = 11;
        expect(engine.getCurrentTime()).toBe(0);
        expect(engine.getPlayPosition()).toBeNull();
        // 120 BPM の 4 拍 = 2 秒 (+ 頭の 0.03 秒) のあとから進む
        ctx().currentTime = 10 + 0.03 + 2 + 0.5;
        expect(engine.isCountingIn()).toBe(false);
        expect(engine.getPlayPosition()).toBeCloseTo(0.5);
    });

    it('カウントの途中で止めると、残りのクリックも止まる', () => {
        engine.countInBeats = 4;
        engine.play();
        engine.stop();
        expect(oscillators.every((o) => o.stopped)).toBe(true);
        expect(engine.isCountingIn()).toBe(false);
    });

    it('再生中の移動 (シーク) では、カウントを入れ直さない', () => {
        engine.countInBeats = 4;
        engine.play();
        ctx().currentTime = 13;
        oscillators.length = 0;
        engine.seek(4);
        expect(oscillators).toHaveLength(0);
        expect(engine.isCountingIn()).toBe(false);
        expect(engine.getPlayPosition()).toBeCloseTo(4);
    });

    it('カウントを入れない設定なら、すぐに進む', () => {
        engine.play();
        expect(oscillators).toHaveLength(0);
        ctx().currentTime = 10.5;
        expect(engine.getPlayPosition()).toBeCloseTo(0.5);
    });
});

describe('MidiNoteRecorder — 録らない', () => {
    it('何も置かない', () => {
        const { recorder, notes } = makeRecorder(() => 0);
        expect(recorder.handle(on(60))).toEqual({ kind: 'ignored' });
        expect(notes).toEqual([]);
    });
    it('録り方を切り替えると、押しかけの鍵盤を忘れる', () => {
        let now: number | null = 0;
        const { recorder, notes } = makeRecorder(() => now);
        recorder.setMode('realtime');
        recorder.handle(on(60));
        recorder.setMode('realtime');
        now = 4;
        expect(recorder.handle(off(60))).toEqual({ kind: 'ignored' });
        expect(notes).toEqual([]);
    });
});

/** Web MIDI API のモック。`send` で鍵盤からのメッセージを流す */
function stubWebMidi(names = ['Keystation 49']) {
    const inputs = names.map((name) => ({ name, state: 'connected', onmidimessage: null as null | ((e: { data: Uint8Array }) => void) }));
    const access = { inputs: { forEach: (fn: (i: (typeof inputs)[number]) => void) => inputs.forEach(fn) }, onstatechange: null as null | (() => void) };
    const request = vi.fn(async () => access);
    (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess = request;
    return {
        request, inputs, access,
        send: (bytes: number[], index = 0, timeStamp?: number) => inputs[index].onmidimessage?.({ data: new Uint8Array(bytes), timeStamp } as { data: Uint8Array }),
    };
}

describe('pickMidiSource', () => {
    it('Web MIDI が在ればそれを使う', async () => {
        const midi = stubWebMidi(['A', 'B']);
        const source = pickMidiSource()!;
        expect(source.kind).toBe('web');
        const received: number[][] = [];
        const devices = vi.fn();
        await source.start((bytes) => received.push(Array.from(bytes)), devices);
        expect(midi.request).toHaveBeenCalledWith({ sysex: false });
        expect(devices).toHaveBeenLastCalledWith(['A', 'B']);
        midi.send([0x90, 60, 100], 1);
        expect(received).toEqual([[0x90, 60, 100]]);
        await source.stop();
        expect(midi.inputs.every((i) => i.onmidimessage === null)).toBe(true);
    });

    it('機器が増えたら、その機器からも受ける', async () => {
        const midi = stubWebMidi(['A']);
        const source = pickMidiSource()!;
        const received: number[][] = [];
        const devices = vi.fn();
        await source.start((bytes) => received.push(Array.from(bytes)), devices);
        midi.inputs.push({ name: 'B', state: 'connected', onmidimessage: null });
        midi.access.onstatechange?.();
        expect(devices).toHaveBeenLastCalledWith(['A', 'B']);
        midi.send([0x90, 62, 90], 1);
        expect(received).toEqual([[0x90, 62, 90]]);
    });

    it('Web MIDI が無く、デスクトップ版の中ならネイティブ側を使う', async () => {
        let handler: ((e: { payload: number[] }) => void) | null = null;
        const unlisten = vi.fn();
        const invoke = vi.fn(async (cmd: string) => {
            if (cmd === 'audio_prepare_piano') return { installed: false };
            return cmd === 'midi_start' ? ['USB Keyboard'] : undefined;
        });
        const listen = vi.fn(async (_name: string, h: (e: { payload: number[] }) => void) => { handler = h; return unlisten; });
        (globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke }, event: { listen } };
        const source = pickMidiSource()!;
        expect(source.kind).toBe('desktop');
        const received: number[][] = [];
        const devices = vi.fn();
        await source.start((bytes) => received.push(Array.from(bytes)), devices);
        // 受け口を用意してから開く
        expect(listen.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[0]);
        expect(listen).toHaveBeenCalledWith('midi-message', expect.any(Function));
        expect(devices).toHaveBeenCalledWith(['USB Keyboard']);
        handler!({ payload: [0x90, 60, 100] });
        expect(received).toEqual([[0x90, 60, 100]]);
        await source.stop();
        expect(unlisten).toHaveBeenCalled();
        expect(invoke).toHaveBeenLastCalledWith('midi_stop', undefined);
    });

    it('どちらも無ければ null', () => {
        expect(pickMidiSource()).toBeNull();
    });
});

/** ピアノロールの代わり。置かれたノートを覚えるだけ */
function FakePianoRoll({ notes, activeTrackId }: { notes: PianoNote[]; activeTrackId: number | null }) {
    const { pianoRollRef } = useDaw();
    useEffect(() => {
        pianoRollRef.current = {
            totalSteps: 128, octaveRange: [2, 7],
            getActiveTrackId: () => activeTrackId,
            // 強さは、渡されたときだけ持たせる (本物のピアノロールと同じ)
            _addNote: (note: string, octave: number, step: number, length: number, options: { velocity?: number } = {}) =>
                notes.push(typeof options.velocity === 'number' ? { note, octave, step, length, velocity: options.velocity } : { note, octave, step, length }),
        };
    }, [pianoRollRef, notes, activeTrackId]);
    return null;
}

function renderBar(notes: PianoNote[], activeTrackId: number | null = 1) {
    return render(<DawProvider><FakePianoRoll notes={notes} activeTrackId={activeTrackId} /><MidiInputBar /><StatusBar /></DawProvider>);
}

describe('MidiInputBar', () => {
    beforeEach(() => { oscillators.length = 0; engine.init(); engine.liveAllNotesOff(); });

    it('使えない環境では、その旨だけを出す', () => {
        renderBar([]);
        expect(screen.getByText(/MIDI 入力はこのブラウザでは使えません/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'MIDI 入力' })).not.toBeInTheDocument();
    });

    it('接続前から手順が見え、録り方を変えると長押し・録音・聴き返しの案内が切り替わる', async () => {
        stubWebMidi();
        localStorage.removeItem('bunri-midi-count-in');
        const { container } = renderBar([]);
        const help = () => container.querySelector('.midi-recording-help');
        expect(help()).toHaveTextContent('まず');
        expect(help()).toHaveTextContent('MIDI 入力');
        expect(screen.queryByLabelText('録り方')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        const mode = await screen.findByLabelText('録り方');
        expect(screen.getByText('鍵盤の録り方')).toBeVisible();
        expect(help()).toHaveTextContent('長押ししても伸びません');
        expect(help()).toHaveTextContent('一音ぶんの横棒');
        fireEvent.change(mode, { target: { value: 'realtime' } });
        expect(help()).toHaveTextContent('▶ で再生してから弾く');
        expect(help()).toHaveTextContent('最初のカウント中は録りません');
        expect(help()).toHaveTextContent('音を鳴らすだけ');
        expect(help()).toHaveTextContent('また鍵盤の演奏を録ります');
        fireEvent.click(screen.getByLabelText('録音前にカウント'));
        expect(help()).not.toHaveTextContent('カウント中');

        fireEvent.change(mode, { target: { value: 'off' } });
        expect(help()).toHaveTextContent('横棒）は増えません');
        expect(help()).not.toHaveTextContent('また鍵盤の演奏を録ります');
    });

    it('つなぐと機器の名前が出て、弾くと音が鳴り、ステップ入力でノートが入る', async () => {
        const midi = stubWebMidi(['Keystation 49']);
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText('Keystation 49')).toBeInTheDocument());

        act(() => { midi.send([0x90, 60, 100]); });
        expect(oscillators).toHaveLength(1);
        expect(oscillators[0].started).toBe(true);
        expect(Math.round(oscillators[0].freq)).toBe(262);          // C4
        act(() => { midi.send([0x80, 60, 0]); });
        expect(oscillators[0].stopped).toBe(true);

        act(() => { midi.send([0x90, 64, 100]); midi.send([0x80, 64, 0]); });
        // 弾いた強さがノートに残る
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 0, length: 4, velocity: 100 }, { note: 'E', octave: 4, step: 4, length: 4, velocity: 100 }]);
        expect(screen.getByText('次の位置: 1 小節 3 拍')).toBeInTheDocument();
    });

    it('デスクトップ版で「再検出」を押しても、鍵盤 1 回でノートは 1 個だけ入る', async () => {
        // MIDI の受け口を、外されるまで全部覚えておく (外し忘れた受け口にも届くように)。
        // ほかの知らせ (再生位置の audio://position など) の受け口は数えない
        const handlers = new Set<(e: { payload: number[] }) => void>();
        const invoke = vi.fn(async (cmd: string) => (cmd === 'midi_start' ? ['USB Keyboard'] : undefined));
        const listen = vi.fn(async (name: string, h: (e: { payload: number[] }) => void) => {
            if (name !== 'midi-message') return () => {};
            handlers.add(h);
            return () => { handlers.delete(h); };
        });
        (globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke }, event: { listen } };
        const send = (bytes: number[]) => { for (const h of [...handlers]) h({ payload: bytes }); };
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText('USB Keyboard')).toBeInTheDocument());
        fireEvent.click(screen.getByRole('button', { name: '再検出' }));
        await waitFor(() => expect(invoke.mock.calls.filter(([cmd]) => cmd === 'midi_start')).toHaveLength(2));
        await waitFor(() => expect(handlers.size).toBe(1));

        act(() => { send([0x90, 60, 100]); send([0x80, 60, 0]); });
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 0, length: 4, velocity: 100 }]);
        expect(screen.getByText('次の位置: 1 小節 2 拍')).toBeInTheDocument();

        // 止めると、受け口は 1 つも残らない
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力を止める' }));
        await waitFor(() => expect(handlers.size).toBe(0));
    });

    it('つないだ機器、鍵盤の操作、置いたノート、案内を、動きの記録に残す', async () => {
        const { activityEntries, resetActivityForTest } = await import('../lib/activity');
        resetActivityForTest();
        const midi = stubWebMidi(['Keystation 49']);
        renderBar([]);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText('Keystation 49')).toBeInTheDocument());
        act(() => { midi.send([0x90, 60, 100]); midi.send([0x80, 60, 0]); });
        // 音域の外 (C1) は置かれず、ステータスバーの案内が記録にも残る
        act(() => { midi.send([0x90, 24, 80]); });
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力を止める' }));

        expect(activityEntries().map((e) => `${e.tag}: ${e.message}`)).toEqual([
            'midi: MIDI 入力を開いた（Keystation 49）',
            'status: MIDI 入力を始めました（Keystation 49）。弾くと音が鳴ります。ノートを置くには、トラックを選んでから弾きます',
            'midi: 押した C4（強さ 100）',
            'midi: ノートを置いた C4（位置 1 小節 1 拍・ステップ 0、長さ 4、強さ 100）',
            'midi: 離した C4',
            'midi: 押した C1（強さ 80）',
            'status: 知らせ: MIDI 入力: この高さはピアノロールの範囲の外なので、ノートを置けません。鍵盤のオクターブを切り替えて、範囲の中の高さで弾いてください',
            'midi: MIDI 入力を止めた',
        ]);
    });

    it('トラックを選ばずに弾くと、ノートが置かれない理由を知らせる。弾き続けても、知らせは 1 つのまま', async () => {
        const { clearNotices, getNotices } = await import('../lib/notice');
        clearNotices();
        const midi = stubWebMidi();
        const notes: PianoNote[] = [];
        renderBar(notes, null);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText('Keystation 49')).toBeInTheDocument());
        act(() => { midi.send([0x90, 60, 100]); midi.send([0x80, 60, 0]); midi.send([0x90, 62, 100]); });
        expect(notes).toEqual([]);
        expect(getNotices().map((n) => [n.kind, n.text])).toEqual([
            ['hint', 'MIDI 入力: 先に、ノートを入れるトラックをクリックして選んでください（いまは音が鳴るだけで、ノートは置かれません）'],
        ]);
        clearNotices();
    });

    it('鍵盤が 1 つも見つからないときは、つないで「再検出」を押すよう知らせる', async () => {
        const { clearNotices, getNotices } = await import('../lib/notice');
        clearNotices();
        stubWebMidi([]);
        renderBar([]);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText(/鍵盤が見つかりません（つないでから/)).toBeInTheDocument());
        expect(getNotices().map((n) => [n.kind, n.text])).toEqual([
            ['hint', 'MIDI 鍵盤が見つかりません。鍵盤をつないで電源を入れてから、「再検出」を押してください'],
        ]);
        clearNotices();
    });

    it('デスクトップ版: 鍵盤がつながっているのに MIDI 入力を始めていないと、画面を開いたときに 1 回だけ知らせる。知らせのボタンで始められる', async () => {
        const { clearNotices, getNotices } = await import('../lib/notice');
        const { resetMidiPortsAnnouncement } = await import('../lib/useMidiInput');
        clearNotices();
        resetMidiPortsAnnouncement();
        const invoke = vi.fn(async (cmd: string) => {
            if (cmd === 'audio_prepare_piano') return { installed: false };
            return cmd === 'midi_ports' || cmd === 'midi_start' ? ['USB Keyboard'] : undefined;
        });
        const unlisten = vi.fn();
        const listen = vi.fn(async () => unlisten);
        (globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke }, event: { listen } };
        const first = renderBar([]);
        await waitFor(() => expect(getNotices()).toHaveLength(1));
        const notice = getNotices()[0];
        expect(notice.kind).toBe('hint');
        expect(notice.text).toBe('MIDI 機器（USB Keyboard）がつながっています。まだ、鍵盤を弾いても何も起きません。「MIDI 入力」を押すと、弾いて音を鳴らしたり、ノートを置いたりできます');
        expect(notice.action?.label).toBe('MIDI 入力を始める');
        // 入力は、まだ開いていない (調べただけ)。ステータスバーの文は変えない
        expect(invoke).not.toHaveBeenCalledWith('midi_start', undefined);
        expect(document.getElementById('status-text')).toHaveTextContent('準備完了');
        expect(getNotices()[0].bump).toBe(0);

        // 知らせのボタンで、入力を始める
        act(() => { notice.action!.run(); });
        await waitFor(() => expect(screen.getByRole('button', { name: 'MIDI 入力を止める' })).toBeInTheDocument());
        expect(invoke).toHaveBeenCalledWith('midi_start', undefined);

        // 「再検出」は、前の受け口を閉じてから開き直す (閉じないと、1 回の打鍵が 2 回届く)
        expect(unlisten).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: '再検出' }));
        await waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
        expect(unlisten).toHaveBeenCalledTimes(1);

        // 画面を開き直しても、もう知らせない
        first.unmount();
        clearNotices();
        renderBar([]);
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(getNotices()).toHaveLength(0);
        resetMidiPortsAnnouncement();
    });

    it('デスクトップ版: 見出しの「MIDI 入力」で始めると、出ていた「つながっています」の知らせは閉じる。一度始めたら、次に開いたときは出さない', async () => {
        const { clearNotices, getNotices } = await import('../lib/notice');
        const { resetMidiPortsAnnouncement } = await import('../lib/useMidiInput');
        clearNotices();
        resetMidiPortsAnnouncement();
        const invoke = vi.fn(async (cmd: string) => {
            if (cmd === 'audio_prepare_piano') return { installed: false };
            return cmd === 'midi_ports' || cmd === 'midi_start' ? ['USB Keyboard'] : undefined;
        });
        (globalThis as { __TAURI__?: unknown }).__TAURI__ = { core: { invoke }, event: { listen: vi.fn(async () => () => {}) } };
        const first = renderBar([]);
        await waitFor(() => expect(getNotices()).toHaveLength(1));
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'MIDI 入力を止める' })).toBeInTheDocument());
        expect(getNotices()).toHaveLength(0);
        expect(localStorage.getItem('bunri-midi-intro-seen')).toBe('1');

        // アプリを開き直したとき (モジュールの中の覚えは消えている) も、もう出さない
        first.unmount();
        resetMidiPortsAnnouncement();
        localStorage.setItem('bunri-midi-intro-seen', '1');
        invoke.mockClear();
        renderBar([]);
        await act(async () => { await Promise.resolve(); await Promise.resolve(); });
        expect(invoke).not.toHaveBeenCalledWith('midi_ports', undefined);
        expect(getNotices()).toHaveLength(0);
        resetMidiPortsAnnouncement();
    });

    it('「録らない」にすると、音は鳴るがノートは入らない', async () => {
        const midi = stubWebMidi();
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        fireEvent.change(screen.getByLabelText('録り方'), { target: { value: 'off' } });
        act(() => { midi.send([0x90, 60, 100]); midi.send([0x80, 60, 0]); });
        expect(oscillators).toHaveLength(1);
        expect(notes).toEqual([]);
    });

    it('トラックを選んでいなければ、ノートを入れずに案内する', async () => {
        const midi = stubWebMidi();
        const notes: PianoNote[] = [];
        renderBar(notes, null);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        act(() => { midi.send([0x90, 60, 100]); });
        expect(notes).toEqual([]);
        expect(screen.getByText(/トラックをクリックして選んでください/)).toBeInTheDocument();
    });

    it('リアルタイム録音は、再生していなければ案内を出す', async () => {
        const midi = stubWebMidi();
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        fireEvent.change(screen.getByLabelText('録り方'), { target: { value: 'realtime' } });
        act(() => { midi.send([0x90, 60, 100]); });
        expect(notes).toEqual([]);
        expect(screen.getByText(/再生してから弾いてください/)).toBeInTheDocument();
    });

    it('リアルタイム録音を選ぶと、録音前のカウントが入る。外すこともでき、設定は覚えている', async () => {
        stubWebMidi();
        localStorage.removeItem('bunri-midi-count-in');
        renderBar([]);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        // ステップ入力のあいだは、カウントを入れない
        expect(engine.countInBeats).toBe(0);
        expect(screen.queryByLabelText('録音前にカウント')).not.toBeInTheDocument();

        fireEvent.change(screen.getByLabelText('録り方'), { target: { value: 'realtime' } });
        expect(screen.getByLabelText('録音前にカウント')).toBeChecked();
        expect(engine.countInBeats).toBe(4);

        fireEvent.click(screen.getByLabelText('録音前にカウント'));
        expect(engine.countInBeats).toBe(0);
        expect(localStorage.getItem('bunri-midi-count-in')).toBe('0');
    });

    it('カウントの間に弾いた音は録らず、案内も出さない。カウントが終わると録る', async () => {
        const midi = stubWebMidi();
        localStorage.removeItem('bunri-midi-count-in');
        localStorage.setItem('bunri-midi-latency-ms', '0');
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        fireEvent.change(screen.getByLabelText('録り方'), { target: { value: 'realtime' } });
        const ctx = engine.ctx as unknown as { currentTime: number };
        ctx.currentTime = 0;
        act(() => { engine.play(); });

        ctx.currentTime = 1;   // カウントの 3 拍目
        act(() => { midi.send([0x90, 60, 100]); midi.send([0x80, 60, 0]); });
        expect(notes).toEqual([]);
        expect(screen.queryByText(/再生してから弾いてください/)).not.toBeInTheDocument();

        // カウント (0.03 + 2 秒) が終わって 0.5 秒 = 4 ステップ目から、1 秒 = 8 ステップ目まで
        ctx.currentTime = 2.03 + 0.5;
        act(() => { midi.send([0x90, 62, 80]); });
        ctx.currentTime = 2.03 + 1.0;
        act(() => { midi.send([0x80, 62, 0]); });
        expect(notes).toEqual([{ note: 'D', octave: 4, step: 4, length: 4, velocity: 80 }]);
        act(() => { engine.stop(); });
        ctx.currentTime = 0;
    });

    it('遅れの補正のぶんだけ、弾いた位置を前へ戻して置く。届くまでの待ちも差し引く', async () => {
        const midi = stubWebMidi();
        localStorage.setItem('bunri-midi-count-in', '0');
        localStorage.removeItem('bunri-midi-latency-ms');
        const notes: PianoNote[] = [];
        renderBar(notes);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        fireEvent.change(screen.getByLabelText('録り方'), { target: { value: 'realtime' } });
        // 任せているあいだは、音の出力の遅れ (この環境では分からないので 0)
        const field = screen.getByLabelText('遅れの補正（ミリ秒）') as HTMLInputElement;
        expect(field.value).toBe('0');
        expect(screen.queryByRole('button', { name: 'おまかせに戻す' })).not.toBeInTheDocument();

        // 250 ミリ秒 = 120 BPM で 2 ステップぶん
        fireEvent.change(field, { target: { value: '250' } });
        expect(localStorage.getItem('bunri-midi-latency-ms')).toBe('250');
        const ctx = engine.ctx as unknown as { currentTime: number };
        ctx.currentTime = 0;
        act(() => { engine.play(); });
        ctx.currentTime = 1.0;                        // 8 ステップ目で押した → 6 ステップ目に置く
        act(() => { midi.send([0x90, 60, 100]); });
        ctx.currentTime = 1.5;
        act(() => { midi.send([0x80, 60, 0]); });
        expect(notes).toEqual([{ note: 'C', octave: 4, step: 6, length: 4, velocity: 100 }]);

        // 機器から届いたのが 125 ミリ秒前 (= 1 ステップぶん) なら、そのぶんも戻す
        ctx.currentTime = 2.0;                        // 16 ステップ目 → 補正 2 + 待ち 1 = 13 ステップ目
        act(() => { midi.send([0x90, 62, 90], 0, performance.now() - 125); });
        ctx.currentTime = 2.5;
        act(() => { midi.send([0x80, 62, 0], 0, performance.now() - 125); });
        expect(notes[1]).toEqual({ note: 'D', octave: 4, step: 13, length: 4, velocity: 90 });

        // おまかせに戻すと、保存した値も消える
        fireEvent.click(screen.getByRole('button', { name: 'おまかせに戻す' }));
        expect(localStorage.getItem('bunri-midi-latency-ms')).toBeNull();
        act(() => { engine.stop(); });
        ctx.currentTime = 0;
    });

    it('止めると、鳴っている音も止まる', async () => {
        const midi = stubWebMidi();
        renderBar([]);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await screen.findByLabelText('録り方');
        act(() => { midi.send([0x90, 60, 100]); });
        expect(oscillators[0].stopped).toBe(false);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力を止める' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'MIDI 入力' })).toBeInTheDocument());
        expect(oscillators[0].stopped).toBe(true);
    });

    it('開けなかったら理由を出す', async () => {
        (navigator as { requestMIDIAccess?: unknown }).requestMIDIAccess = vi.fn(async () => { throw new Error('許可されませんでした'); });
        renderBar([]);
        fireEvent.click(screen.getByRole('button', { name: 'MIDI 入力' }));
        await waitFor(() => expect(screen.getByText(/MIDI 入力を開けませんでした。.*許可されませんでした/)).toBeInTheDocument());
    });
});

describe('練習画面の鍵盤の案内', () => {
    it('練習の選択と異なるときも実際の録り方を示し、未接続なら録れるとは案内しない', async () => {
        engine.init();
        const part = engine.addTrack('お手本');
        const attempt = engine.addTrack('練習');
        let daw: ReturnType<typeof useDaw> | null = null;
        function ReadDaw() {
            const state = useDaw();
            useEffect(() => { daw = state; }, [state]);
            return null;
        }
        const midi: import('../lib/useMidiInput').MidiInputController = {
            available: true, connected: true, devices: ['Keys'], mode: 'off', countIn: true,
            cursor: 0, stepLength: 4, latencyMs: 0, latencyAuto: true,
            setMode: vi.fn(), setCountIn: vi.fn(), setCursor: vi.fn(), setStepLength: vi.fn(), setLatencyMs: vi.fn(),
            connect: vi.fn().mockResolvedValue(true), disconnect: vi.fn().mockResolvedValue(undefined), setPracticeHooks: vi.fn(), setPlayHandler: vi.fn(),
        };
        const app = () => <DawProvider><ReadDaw /><PracticeProvider midi={midi}><PracticeControls /></PracticeProvider></DawProvider>;
        const { container, rerender } = render(app());
        act(() => { daw!.openPractice(part.id, attempt.id); });
        act(() => { daw!.updatePractice({ input: 'midi-step' }); });
        const help = () => container.querySelector('.midi-recording-help');
        expect(screen.getByRole('radio', { name: '同じ長さで 1 音ずつ置く（ステップ入力）' })).toBeChecked();
        expect(help()).toHaveTextContent('音だけが鳴り');
        expect(help()).not.toHaveTextContent('長押ししても伸びません');

        midi.mode = 'realtime';
        rerender(app());
        expect(help()).toHaveTextContent('▶ で再生してから弾く');
        expect(help()).toHaveTextContent('「聴く」を「自分」');
        midi.connected = false;
        rerender(app());
        expect(help()).toHaveTextContent('鍵盤の入力はまだつながっていません');
        expect(help()).not.toHaveTextContent('押した長さでノート');
    });
});
