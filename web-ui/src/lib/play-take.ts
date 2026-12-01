/**
 * bunri DAW — 「弾く」画面の録音（弾いたフレーズを、新しいトラックのノートにする）。
 *
 * - 録音ボタンを押しても、最初の鍵を押すまでは始めない（頭の無音を入れない）
 * - テンポに合わせて弾いていない前提なので、位置と長さは、プロジェクトのテンポでステップに直し、1/60 ステップに
 *   丸めるだけにする（16 分音符などには寄せない。寄せたいときは、ピアノロールの操作で行う）
 * - 置く位置は、いまの再生位置（カーソル）から
 * - 録るたびに新しいトラック「演奏 N」を作る。音色は、そのとき弾いていた音色
 * - ペダルは、録るノートに反映しない（ノートの長さは、鍵を離すまで）
 *
 * 時刻はミリ秒（`performance.now()` など、単調に進むもの）で受け取る。
 */
import type { AudioEngine, PianoNote, Track } from './engine';
import { normLength, normStep, STEPS_PER_BEAT } from './grid';
import { pitchToNote } from './midi-input';
import { DRUM_PART } from './drums';

/** 録っている途中の 1 音。 */
interface Pressed {
    pitch: number;
    velocity: number;
    /** 録り始めからのミリ秒 */
    startMs: number;
}

/** 録り終えた 1 音（録り始めからのミリ秒）。 */
export interface TakeNote {
    pitch: number;
    velocity: number;
    startMs: number;
    durationMs: number;
}

/**
 * 1 回ぶんの録音。`arm` で待ち始め、最初の `noteOn` で録り始め、`finish` で録り終える。
 */
export class PlayTake {
    /** 録り始めた時刻（最初の鍵を押した時刻）。まだなら null */
    private origin: number | null = null;
    private held = new Map<number, Pressed>();
    private done: TakeNote[] = [];

    /** 録り始めているか（最初の鍵を押したか）。 */
    get started(): boolean { return this.origin !== null; }

    /** 録り終えた音と、押している途中の音の数。 */
    get count(): number { return this.done.length + this.held.size; }

    /** 鍵を押した。 */
    noteOn(pitch: number, velocity: number, at: number): void {
        if (this.origin === null) this.origin = at;
        // 押したままもう一度押された（同じ高さが 2 つの入力から来たなど）ときは、前の音をそこで終える
        this.release(pitch, at);
        this.held.set(pitch, { pitch, velocity, startMs: at - this.origin });
    }

    /** 鍵を離した。押していない高さは何もしない。 */
    noteOff(pitch: number, at: number): void {
        this.release(pitch, at);
    }

    /**
     * 録り終える。押している途中の音は、ここで離したことにする。
     * @returns 録った音（始まりの順）
     */
    finish(at: number): TakeNote[] {
        for (const pitch of [...this.held.keys()]) this.release(pitch, at);
        return [...this.done].sort((a, b) => a.startMs - b.startMs || a.pitch - b.pitch);
    }

    private release(pitch: number, at: number): void {
        const pressed = this.held.get(pitch);
        if (!pressed || this.origin === null) return;
        this.held.delete(pitch);
        this.done.push({ ...pressed, durationMs: Math.max(0, at - this.origin - pressed.startMs) });
    }
}

/**
 * 録った音を、ピアノロールのノートにする。
 * @param notes - 録った音
 * @param bpm - プロジェクトのテンポ
 * @param fromStep - 置き始める位置（ステップ）
 */
export function takeToNotes(notes: readonly TakeNote[], bpm: number, fromStep: number): PianoNote[] {
    const stepsPerMs = (bpm / 60) * STEPS_PER_BEAT / 1000;
    return notes.map((n) => {
        const { note, octave } = pitchToNote(n.pitch);
        return {
            note, octave,
            step: normStep(Math.max(0, fromStep) + n.startMs * stepsPerMs),
            length: normLength(n.durationMs * stepsPerMs),
            velocity: Math.max(1, Math.min(127, Math.round(n.velocity))),
        };
    });
}

/** 新しいトラックの名前（「演奏 1」「演奏 2」…。使われていない、いちばん小さい番号）。 */
export function nextTakeName(tracks: readonly Pick<Track, 'name'>[]): string {
    const used = new Set(tracks.map((t) => t.name));
    let n = 1;
    while (used.has(`演奏 ${n}`)) n++;
    return `演奏 ${n}`;
}

/**
 * 録った音を、新しいトラックとして足す（元に戻す記録は、呼ぶ側で囲む）。
 * @param engine - トラックを足す先
 * @param notes - 録った音のノート（`takeToNotes`）
 * @param options.instrumentId - 弾いていた音色
 * @param options.drums - ドラムの音色で弾いたか（ドラムのトラックにする）
 */
export function addTakeTrack(engine: AudioEngine, notes: PianoNote[], options: { instrumentId?: string; drums?: boolean }): Track {
    const track = engine.addTrack(nextTakeName(engine.tracks));
    track.pianoNotes = notes;
    if (options.instrumentId) track.instrumentId = options.instrumentId;
    if (options.drums) track.part = DRUM_PART;
    return track;
}
