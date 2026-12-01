/**
 * 鍵盤の試聴のサステインペダルと音量（Web Audio で鳴らすとき。lib/engine.ts）のテスト。
 * AudioContext は、止めた音とつないだ先を記録する偽物。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

class MockParam {
    value = 1;
    setValueAtTime(v: number) { this.value = v; }
    linearRampToValueAtTime() {}
    exponentialRampToValueAtTime() {}
}
class MockNode {
    gain = new MockParam();
    frequency = new MockParam();
    type = '';
    out: MockNode | null = null;
    stopped = false;
    connect(node: MockNode) { this.out = node; return node; }
    disconnect() {}
    start() {}
    stop() { this.stopped = true; }
}
const oscillators: MockNode[] = [];
class MockContext {
    currentTime = 0;
    state = 'running';
    sampleRate = 48000;
    destination = new MockNode();
    createGain() { return new MockNode(); }
    createStereoPanner() { const node = new MockNode(); (node as unknown as { pan: { value: number } }).pan = { value: 0 }; return node; }
    createBiquadFilter() { return new MockNode(); }
    createOscillator() { const node = new MockNode(); oscillators.push(node); return node; }
    createBuffer(_c: number, length: number) { const data = new Float32Array(length); return { length, duration: length / 48000, numberOfChannels: 1, getChannelData: () => data }; }
    createBufferSource() { return new MockNode(); }
}
// @ts-expect-error AudioContext モック
globalThis.AudioContext = MockContext;

const { default: engine } = await import('../lib/engine');

/** 鳴っている (止めていない) 三角波の数。 */
const sounding = () => oscillators.filter((o) => !o.stopped).length;

beforeEach(() => {
    oscillators.length = 0;
    engine.init();
    engine.liveAllNotesOff();
    engine.livePedal(false);
    engine.setLiveGain(1);
});
afterEach(() => { engine.liveAllNotesOff(); engine.livePedal(false); });

describe('鍵盤の試聴のペダル（Web Audio）', () => {
    it('踏んでいるあいだに離した鍵は、ペダルを離すまで鳴り、離すと止まる', () => {
        engine.livePedal(true);
        engine.liveNoteOn(60, 96);
        engine.liveNoteOn(64, 96);
        engine.liveNoteOff(60);
        engine.liveNoteOff(64);
        expect(sounding()).toBe(2);
        expect(engine.isLivePedalDown()).toBe(true);
        engine.livePedal(false);
        expect(sounding()).toBe(0);
        expect(engine.liveVoices.size).toBe(0);
    });

    it('ペダルで残した高さを弾き直すと、前の音は止まって新しい音 1 つになる', () => {
        engine.livePedal(true);
        engine.liveNoteOn(60, 96);
        engine.liveNoteOff(60);
        engine.liveNoteOn(60, 96);
        expect(sounding()).toBe(1);
        // 押したままペダルを離しても、押している音は止まらない
        engine.livePedal(false);
        expect(sounding()).toBe(1);
        engine.liveNoteOff(60);
        expect(sounding()).toBe(0);
    });

    it('すべて離すと、ペダルで残した音も止まる', () => {
        engine.livePedal(true);
        engine.liveNoteOn(67, 96);
        engine.liveNoteOff(67);
        engine.liveAllNotesOff();
        expect(sounding()).toBe(0);
    });
});

describe('鍵盤の試聴の音量（Web Audio）', () => {
    it('試聴の音は音量の部品を通り、曲の音量 (masterGain) とは別に変わる', () => {
        engine.liveNoteOn(60, 96);
        const voice = engine.liveVoices.get(60)!;
        const live = (voice.gain as unknown as MockNode).out!;
        expect(live).not.toBe(engine.masterGain);
        expect((live as MockNode).out).toBe(engine.masterGain);
        engine.setLiveGain(0.5);
        expect(live.gain.value).toBe(0.5);
        // 範囲の外は丸める
        engine.setLiveGain(9);
        expect(live.gain.value).toBe(4);
        engine.setLiveGain(Number.NaN);
        expect(live.gain.value).toBe(1);
    });
});
