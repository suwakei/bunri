/**
 * bunri DAW — リアルタイム再生エンジン
 * トラック管理、クリップ再生、ピアノノート再生、メトロノーム、録音を担当
 *
 * 音を鳴らす先は 2 つ在る。呼ぶ側（画面の部品）からは、どちらで鳴っているかは見えない。
 *
 * - デスクトップ版: Rust の engine（lib/native-audio.ts を通す）。再生・停止・位置・区間ループ・メトロノーム・
 *   録音前のカウント・鍵盤の試聴を任せる。曲の内容は、再生を始めるときに渡す
 * - ブラウザ（開発用のブラウザ起動と自動テスト）と、Rust の呼び出しが失敗したあと: Web Audio（ここに書いてある予約の処理）
 *
 * 書き出しもデスクトップ版では同じ Rust の楽器を使う。録音と音声のデコードは Web Audio が受け持つ。
 * トラックの `gainNode` / `panNode` も、どちらのときも今の値を持たせておく（途中で Web Audio に切り替わっても、そのまま鳴らせる）。
 */
import { apiFetch, isDesktop } from './api';
import { nativeAudio, type LiveThruConfig, type NativePlayback, type PlayRequest } from './native-audio';
import type { LatencyMode } from './play-mode';
import { rememberSource } from './audio-sources';
import { audioStartOf, clipPortion, fadeEnvelope, playLength } from './clip';
import { playDrum } from './drum-sound';
import { drumRowOfNote, drumRowOfPitch, isDrumTrack, type DrumVoice } from './drums';
import { SWING_NONE, normLength, normStep, stepSeconds, type ProjectGrid } from './grid';
import { beatsInSegment, clampToLoop, clipInSegment, loopLength, loopPosition, loopSegment, noteInSegment, type LoopRange, type LoopSegment } from './loop';

/**
 * 速度を変えたときに、そのトラックのクリップの代わりに鳴らす音声（練習画面の「速度」。lib/practice-audio.ts が作る）。
 * 区間 `[start, end)` を、音の高さを変えずに `rate` 倍の速さにしたもの。
 */
export interface StretchedAudio {
    trackId: number;
    start: number;
    end: number;
    rate: number;
    buffer: AudioBuffer;
}

/** 区間ループで、先に鳴らしておく長さ (秒)。画面の裏で見回りが遅れても途切れないよう、長めに取る */
const LOOP_LOOKAHEAD = 1.5;
/** 区間ループの見回りの間隔 (ミリ秒) */
const LOOP_TICK_MS = 100;
/** 区間のつなぎ目で、ぷつっと鳴らないように上げ下げする長さ (秒) */
const LOOP_FADE = 0.004;

/** 区間ループで再生しているあいだの状態。 */
interface LoopPlayback {
    loop: LoopRange;
    /** 再生を始めた曲の時刻 */
    startPos: number;
    /** 再生を始めた時刻 (AudioContext の時計) */
    startWhen: number;
    rate: number;
    /** 次に用意する周 */
    next: number;
    tracks: Track[];
    timer: ReturnType<typeof setInterval> | null;
}

/**
 * ピアノロール上の1ノートを表すデータ構造。
 * ステップ単位（16分音符基準）で位置と長さを保持する。
 */
/**
 * MIDI ファイルからお手本として読み込んだトラックの、パートの名前（`Track.part`）。
 * パート分離で作ったパート（`bass` など）と区別する。パートを分け直しても消さず、
 * 音声が無いので、お手本のノートを鳴らす（`soundingNotes`）。
 */
export const MIDI_PART = 'midi';

/** 強さを持たないノートの強さ。MIDI の書き出しにも、この値を使ってきた。 */
export const DEFAULT_VELOCITY = 96;

/** ノートの音量の基準（強さが `DEFAULT_VELOCITY` のときの、オシレータの山の高さ）。 */
const NOTE_LEVEL = 0.25;

/**
 * ノートの強さを、鳴らす音量にする。強さが無ければ（または `DEFAULT_VELOCITY` なら）これまでと同じ音量。
 * 弱すぎて聞こえないノートを作らないよう、下は基準の 2 割で止める。
 * 再生・区間ループ・書き出し・鍵盤の試聴が、どれもこれを使う（弾いたときと、録って再生したときの音量を同じにする）。
 * @param velocity - 強さ（1〜127）。省略すると `DEFAULT_VELOCITY`
 * @returns オシレータの山の高さ
 */
export function noteLevel(velocity?: number): number {
    const v = typeof velocity === 'number' && Number.isFinite(velocity) ? Math.max(1, Math.min(127, velocity)) : DEFAULT_VELOCITY;
    return NOTE_LEVEL * Math.max(0.2, v / DEFAULT_VELOCITY);
}

/**
 * ノートを写す。強さは、持っているときだけ写す（持たないノートに `velocity: undefined` を付けない。
 * 保存したものや、元に戻すための控えと、項目の有無まで同じにするため）。
 *
 * 位置と長さは、1/60 ステップの倍数にそろえる（lib/grid.ts の `normStep` / `normLength`。整数は整数のまま。
 * 正の長さは、1/60 ステップより短くしない）。
 * ノートを作る・貼る・読み込む場所はここを通るので、端数の付いた値がトラックに入らない。
 */
export function cloneNote(n: PianoNote): PianoNote {
    const copy: PianoNote = { note: n.note, octave: n.octave, step: normStep(n.step), length: normLength(n.length) };
    if (typeof n.velocity === 'number') copy.velocity = n.velocity;
    return copy;
}

export interface PianoNote {
    /** 音名（例: "C", "C#", "D"） */
    note: string;
    /** オクターブ番号（0〜8） */
    octave: number;
    /** 開始ステップ（16分音符単位。小数も可: 0.5 = 32 分、4/3 = 8 分の三連。1/60 ステップの倍数にそろえて持つ） */
    step: number;
    /** 音長（ステップ数。小数も可） */
    length: number;
    /**
     * 強さ（ベロシティ。1〜127）。MIDI 鍵盤で弾いたノート、MIDI ファイルから読み込んだノート、
     * 採譜したお手本が持つ。無いノート（マウスで置いたもの、以前のプロジェクト）は `DEFAULT_VELOCITY` として扱う
     */
    velocity?: number;
}

/** 押したときの音色と番号。切り替えた後の離鍵で、別の声を止めないために使う。 */
export interface LiveNoteHandle { voiceId: number; instrumentId?: string }

/**
 * タイムライン上に配置された音声クリップ。
 * デコード済み AudioBuffer とタイムライン上の開始位置を持つ。
 *
 * 音声は書き換えずに、その中のどこからどこまでを鳴らすか（`audioStart`・`duration`）と、頭と終わりの音量の
 * 上げ下げ（`fadeIn`・`fadeOut`）を持つ。計算と操作は lib/clip.ts。項目の無いクリップは、音声の全体をそのまま鳴らす。
 */
export interface Clip {
    /** デコード済み PCM バッファ */
    buffer: AudioBuffer;
    /** タイムライン上の開始位置（秒） */
    offset: number;
    /** クリップの表示名 */
    name: string;
    /** 鳴らす長さ（秒）。`audioStart` から数えて、音声の残りを超えない */
    duration: number;
    /** 音声の中の、鳴らし始める位置（秒）。無ければ 0（音声の頭から） */
    audioStart?: number;
    /** フェードインの長さ（秒）。無ければ 0 */
    fadeIn?: number;
    /** フェードアウトの長さ（秒）。無ければ 0 */
    fadeOut?: number;
    /**
     * 音声が無いクリップ（以前の形式のプロジェクトは音声を持っていない）。`buffer` は無音の置き場所で、
     * 画面は「音声を読み込み直す」を出す（components/MissingAudioBar.tsx）。
     */
    missing?: boolean;
}

/**
 * ミキサートラック。クリップとピアノノートをまとめ、
 * ゲイン/パン/ミュート/ソロを制御する WebAudio ノードを保持する。
 */
export interface Track {
    /** 打ち込んだノートを鳴らす楽器。未指定は既定のピアノ（従来のドラムは合成音）。 */
    instrumentId?: string;
    /** トラック固有 ID（1始まりの連番） */
    id: number;
    /** トラック表示名 */
    name: string;
    /** タイムライン上のクリップ一覧 */
    clips: Clip[];
    /** ピアノロールのノート一覧 */
    pianoNotes: PianoNote[];
    /**
     * お手本のノート（原曲を採譜した時点の控え）。差分コーチが打ち込みと比べる相手。
     * 採譜で作ったトラックにだけ在り、ピアノロールで編集しても変わらない。
     */
    referenceNotes?: PianoNote[];
    /**
     * 学ぶ流れの中での役割。
     * - `song`: 取り込んだ原曲の音声を置いたトラック
     * - `part`: パート分離で作った、パートの音声（とお手本）を持つトラック
     * - `practice`: そのパートを自分で打ち込むトラック（「このパートを練習する」で作る）
     * 自由に作ったトラックには無い。
     */
    role?: 'song' | 'part' | 'practice';
    /** パートの名前（API の識別子。`bass` など）。`part` と `practice` のトラックに在る */
    part?: string;
    /** 練習のトラックが、どのパートのトラックのお手本を見ながら打ち込むか（トラック ID） */
    practiceOf?: number;
    /** ゲイン量（dB） */
    gain: number;
    /** パン位置（-1.0〜1.0） */
    pan: number;
    /** ミュート状態 */
    mute: boolean;
    /** ソロ状態 */
    solo: boolean;
    /** WebAudio GainNode */
    gainNode: GainNode;
    /** WebAudio StereoPannerNode */
    panNode: StereoPannerNode;
}

/**
 * 音名（例: "A4", "C#3"）を周波数（Hz）にマッピングするテーブル。
 * A4 = 440 Hz を基準に 12 平均律で計算済み。
 * @example NOTE_FREQ["A4"] // => 440
 */
const NOTE_FREQ: Record<string, number> = {};
(() => {
    const names = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
    for (let oct = 0; oct <= 8; oct++) {
        for (let i = 0; i < 12; i++) {
            const midi = (oct + 1) * 12 + i;
            const freq = 440 * Math.pow(2, (midi - 69) / 12);
            NOTE_FREQ[`${names[i]}${oct}`] = freq;
        }
    }
})();

/**
 * WebAudio API を使ったリアルタイム再生エンジン。
 * トラック管理・クリップスケジューリング・ピアノノート再生・
 * メトロノーム・マイク録音・WAV書き出しを一元管理する。
 */
class AudioEngine {
    ctx: AudioContext | null = null;
    masterGain: GainNode | null = null;
    isPlaying: boolean;
    isRecording: boolean;
    startTime: number;
    playOffset: number;
    bpm: number;
    beatsPerBar: number;
    /**
     * 1 小節目の 1 拍目の位置（秒）。ピアノロールのステップ 0 はここに当たる。
     * 曲を取り込むとカルテの 1 拍目の位置になる（lib/grid.ts）。自由に作るときは 0
     */
    gridOffset: number;
    /**
     * スウィング（0.5 = ずらさない 〜 0.75）。刻みが 8 分か 16 分のときの、ノートを置く・動かす位置と
     * グリッドの線に効く（lib/snap.ts）。再生には使わない（ノートは、ずらした位置のまま持っている）
     */
    swing: number = SWING_NONE;
    /** メトロノームを鳴らすか（`metronomeEnabled` の中身。画面は `metronomeEnabled` を書き換える） */
    private _metronomeEnabled = false;
    metronomeInterval: ReturnType<typeof setInterval> | null = null;

    tracks: Track[] = [];
    nextTrackId: number;

    /** 鍵盤を押している間だけ鳴らす音（MIDI 入力のモニター用）。キーは MIDI ノート番号 */
    liveVoices: Map<number, { osc: OscillatorNode; gain: GainNode }> = new Map();

    mediaStream: MediaStream | null = null;
    mediaRecorder: MediaRecorder | null = null;
    recordedChunks: Blob[] = [];

    activeSources: (AudioBufferSourceNode | OscillatorNode)[] = [];
    soloTrackId: number | null = null;

    /**
     * 区間ループ（曲の時刻、秒）。在るあいだ、再生はこの区間を繰り返す。練習画面だけが決める
     * （練習画面を離れると null に戻す）。
     */
    loopRange: LoopRange | null = null;
    /**
     * 速度（練習画面。1 = そのまま）。区間ループの中でだけ効く。ノートとメトロノームは間隔を伸ばして鳴らし、
     * クリップは `stretched`（高さを変えずに伸ばした音声）が在るトラックだけ鳴らす。
     */
    tempoRate = 1;
    /** 速度を変えたときに鳴らす、伸ばした音声 */
    stretched: StretchedAudio | null = null;
    /**
     * 練習画面の「聴く」。在るあいだは、ミュートとソロの代わりに、ここに在るトラックだけを鳴らす。
     * トラックのミュート・ソロは書き換えないので、プロジェクトにも、元に戻す履歴にも残らない。
     * 書き出し（mixdown）は従わない（書き出すのはプロジェクトのミュートとソロのとおり）。
     */
    listenOverride: Set<number> | null = null;
    /**
     * 録音前のカウントの拍数。0 なら入れない。MIDI 入力のリアルタイム録音を選んでいるあいだ、
     * 1 小節ぶんの拍数が入る（`lib/useMidiInput.ts`）。`play()` が、曲を鳴らす前にこの数だけクリックを鳴らす
     */
    countInBeats = 0;
    /** 録音前のカウントが終わる時刻（AudioContext の時計）。カウントしていなければ 0 */
    countInUntil = 0;
    /** 録音前のカウントのクリック（途中で止めるときに使う） */
    countInClicks: OscillatorNode[] = [];
    /** 区間ループで再生しているあいだの状態 */
    private loopPlayback: LoopPlayback | null = null;
    /** Rust の engine で再生しているあいだの状態（lib/native-audio.ts）。Web Audio で鳴らしているときは null */
    private nativePlayback: NativePlayback | null = null;
    /** Rust の engine で鳴らしている鍵盤の試聴（MIDI ノート番号 → 強さ） */
    private nativeHeld: Map<number, LiveNoteHandle & { velocity: number }> = new Map();
    private nextLiveVoice = 1;
    private liveInstrumentId: string | undefined;
    /** サステインペダルを踏んでいるか（Web Audio で鳴らすとき。Rust は自分で持つ） */
    private liveSustain = false;
    /** ペダルを踏んでいるあいだに離した鍵（Web Audio。ペダルを離したときに止める） */
    private liveSustained = new Set<number>();
    /** 鍵盤の試聴の音量（倍率） */
    private liveGainValue = 1;
    /** 鍵盤の試聴を通す音量の部品（Web Audio。最初に使うときに作る） */
    private liveGainNode: GainNode | null = null;
    /** 素材が足りないときの知らせ。画面の状態管理が受け取る。 */
    onInstrumentUnavailable: ((message: string) => void) | null = null;

    constructor() {
        this.isPlaying = false;
        this.isRecording = false;
        this.startTime = 0;
        this.playOffset = 0;
        this.bpm = 120;
        this.beatsPerBar = 4;
        this.gridOffset = 0;
        this.nextTrackId = 1;
        nativeAudio.onFailure = () => this._onNativeFailure();
        nativeAudio.onUnavailable = (message) => {
            this.nativeHeld.clear();
            nativeAudio.liveAllOff();
            this.stop();
            this.onInstrumentUnavailable?.(message);
        };
        nativeAudio.onInterrupted = () => this._onNativeInterrupted();
        nativeAudio.project = () => this._nativeBuffers();
    }

    /**
     * メトロノームを鳴らすか。画面（ヘッダのボタン）が直接書き換える。
     * Rust の engine で再生している最中に書き換えたら、すぐ Rust に伝える。
     */
    get metronomeEnabled(): boolean {
        return this._metronomeEnabled;
    }

    set metronomeEnabled(enabled: boolean) {
        const next = !!enabled;
        if (next === this._metronomeEnabled) return;
        this._metronomeEnabled = next;
        if (this.nativePlayback) nativeAudio.setMetronome(next);
    }

    /** 再生を Rust の engine に任せるか（デスクトップ版で、Rust の呼び出しが失敗していないあいだ）。 */
    usesNativeAudio(): boolean {
        return nativeAudio.enabled();
    }

    /**
     * 音を出す準備が終わるまで待つ。Rust の engine を使うときは、出力デバイスを開き終わる
     * （か、開けずに Web Audio に切り替わる）まで。Web Audio のときは、すぐ終わる。
     * `outputLatencySec()` は、このあとで読むと Rust の値になる。
     */
    audioReady(): Promise<void> {
        return this.usesNativeAudio() ? nativeAudio.whenReady() : Promise.resolve();
    }

    /** いまの曲で使っている音声（Rust に送っておくもの）。音声の無いクリップ（`missing`）は入れない。 */
    private _nativeBuffers(): AudioBuffer[] {
        const out: AudioBuffer[] = [];
        for (const track of this.tracks) {
            for (const clip of track.clips) if (!clip.missing) out.push(clip.buffer);
        }
        if (this.stretched) out.push(this.stretched.buffer);
        return out;
    }

    /** クリップの音声を、裏で Rust に送り始める（使わなくなった音声は捨てる）。Web Audio のときは何もしない。 */
    private _syncNativeClips(): void {
        if (this.usesNativeAudio()) nativeAudio.syncClips();
    }

    /**
     * そのトラックを Rust の engine で鳴らすか。Web Audio の再生と同じ判定:
     * トラック単体の再生ならそのトラックだけ、ふつうの再生なら `playbackTracks()`（ミュート・ソロ・「聴く」）。
     */
    private _nativeAudible(track: Track, playing: Track[] = this.playbackTracks()): boolean {
        // 単体の試聴は、そのトラックを選んだ操作を優先する。通常再生の設定は書き換えない。
        if (this.soloTrackId !== null) return track.id === this.soloTrackId;
        const on = this.listenOverride ? this.listenOverride.has(track.id) : !track.mute;
        return on && playing.includes(track);
    }

    /** Rust の engine で再生しているなら、トラックの音量・パン・鳴らすかを伝える。 */
    private _sendNativeMix(track: Track, playing?: Track[]): void {
        if (!this.nativePlayback) return;
        nativeAudio.setTrack(track.id, { gainDb: track.gain, pan: track.pan, audible: this._nativeAudible(track, playing) });
    }

    /**
     * いまのトラックの状態を Rust の engine に合わせる: クリップの音声を送り始め、再生中なら全トラックの
     * 音量・パン・鳴らすかを伝える。トラックを、このクラスのメソッドを通さずに書き換えたあとで呼ぶ
     * （元に戻す・やり直す、ソロの切り替え、プロジェクトを開いたとき）。Web Audio のときは何もしない。
     */
    syncNative(): void {
        if (!this.usesNativeAudio()) return;
        nativeAudio.syncClips();
        if (!this.nativePlayback) return;
        const playing = this.playbackTracks();
        for (const track of this.tracks) this._sendNativeMix(track, playing);
    }

    /**
     * Rust の呼び出しが失敗したとき（lib/native-audio.ts が呼ぶ）。このあとは Web Audio で鳴らす。
     * 再生中だったら、同じ位置から Web Audio で鳴らし直す。押したままの鍵盤も鳴らし直す。
     */
    private _onNativeFailure(): void {
        const held = [...this.nativeHeld];
        this.nativeHeld.clear();
        const playback = this.nativePlayback;
        this.nativePlayback = null;
        if (this.ctx) for (const [pitch, voice] of held) this.liveNoteOn(pitch, voice.velocity);
        if (!playback || !this.isPlaying) return;
        const at = nativeAudio.position(playback);
        const single = this.soloTrackId;
        this.isPlaying = false;
        this.playOffset = at.position;
        // カウントが終わる前だったら、カウントから鳴らし直す
        if (single !== null) this.playSingleTrack(single);
        else this.play(null, { countIn: at.countingIn });
    }

    /**
     * AudioContext とマスターゲインを初期化する。
     * 既に初期化済みの場合は作り直さない。
     *
     * 画面を開いた時点 (利用者がまだ何も操作していない時点) で作った AudioContext は、
     * ブラウザが止めた状態 (suspended) にしていることがある。そのままだと、鍵盤を押しても
     * 音が出ないので、呼ばれるたびに起こす (再生や試し聴きは、利用者の操作から呼ばれる)。
     */
    init(): void {
        if (this.ctx) {
            if (this.ctx.state === 'suspended' && typeof this.ctx.resume === 'function') {
                void this.ctx.resume().catch(() => { /* 起こせなくても、次の操作でもう一度試す */ });
            }
            return;
        }
        this.ctx = new AudioContext();
        this.masterGain = this.ctx.createGain();
        this.masterGain.connect(this.ctx.destination);
    }

    /** いまのグリッド（テンポ・拍子・1 小節目の位置）。 */
    get grid(): ProjectGrid {
        return { bpm: this.bpm, beatsPerBar: this.beatsPerBar, offsetSec: this.gridOffset };
    }

    /**
     * Rust の再生が、頼んでいないのに止まったとき（出力デバイスが外れたなど。lib/native-audio.ts が呼ぶ）。
     * 止まった位置から鳴らし直す（Rust が出力を開き直す。開けなければ、失敗として Web Audio に切り替わる）。
     */
    private _onNativeInterrupted(): void {
        if (!this.nativePlayback || !this.isPlaying) return;
        const position = this.getCurrentTime();
        const single = this.soloTrackId;
        this.stop();
        this.playOffset = position;
        if (single !== null) this.playSingleTrack(single);
        else this.play(null, { countIn: false });
    }

    /**
     * 新しいトラックの既定の名前を返す。いま在る "Track N" のいちばん大きい番号の次を使う。
     * 本数 + 1 にすると、途中のトラックを消してから足したときに、同じ名前が 2 本できる。
     * @returns "Track N" の形の、ほかのトラックと重ならない名前
     */
    _nextTrackName(): string {
        let last = 0;
        for (const track of this.tracks) {
            const match = /^Track (\d+)$/.exec(track.name);
            if (match) last = Math.max(last, Number(match[1]));
        }
        return `Track ${last + 1}`;
    }

    /**
     * 新しいトラックを追加し、WebAudio ノードをマスターに接続する。
     * @param name - トラック名（省略時は "Track N"）
     * @returns 作成した Track オブジェクト
     */
    addTrack(name?: string): Track {
        this.init();
        const track: Track = {
            id: this.nextTrackId++,
            name: name || this._nextTrackName(),
            clips: [],
            pianoNotes: [],
            gain: 0,
            pan: 0,
            mute: false,
            solo: false,
            gainNode: this.ctx!.createGain(),
            panNode: this.ctx!.createStereoPanner(),
        };
        track.panNode.connect(track.gainNode);
        track.gainNode.connect(this.masterGain!);
        this.tracks.push(track);
        return track;
    }

    /**
     * 指定 ID のトラックをエンジンから削除する。
     * @param trackId - 削除するトラックの ID
     */
    removeTrack(trackId: number | string): void {
        trackId = Number(trackId);
        this.tracks = this.tracks.filter(t => t.id !== trackId);
        this._syncNativeClips();
    }

    /**
     * トラックの並びを変え、指定したトラックのすぐ後ろに置く。
     * 練習のトラックを、そのパートのトラックの隣に並べるのに使う。
     * @param trackId - 動かすトラックの ID
     * @param afterId - このトラックの後ろに置く
     */
    moveTrackAfter(trackId: number, afterId: number): void {
        const track = this.getTrack(trackId);
        if (!track || !this.getTrack(afterId)) return;
        this.tracks = this.tracks.filter(t => t.id !== trackId);
        const index = this.tracks.findIndex(t => t.id === afterId);
        this.tracks.splice(index + 1, 0, track);
    }

    /**
     * 指定 ID のトラックを取得する。
     * @param trackId - 検索するトラック ID
     * @returns 見つかった Track、存在しない場合は undefined
     */
    getTrack(trackId: number | string): Track | undefined {
        trackId = Number(trackId);
        return this.tracks.find(t => t.id === trackId);
    }

    /**
     * トラックのゲインを更新する。ミュート中は音量を 0 に保つ。
     * @param trackId - 対象トラック ID
     * @param db - ゲイン量（dB）
     */
    updateTrackGain(trackId: number | string, db: number): void {
        const track = this.getTrack(trackId);
        if (!track) return;
        track.gain = db;
        this.applyTrackGain(track);
    }

    /**
     * トラックの音量を、再生のつなぎに当てる。単体試聴中は選んだトラックを鳴らす。
     * 通常再生は練習画面の「聴く」（`listenOverride`）、無ければミュートに従う。
     */
    applyTrackGain(track: Track): void {
        const on = this.isPlaying && this.soloTrackId !== null
            ? track.id === this.soloTrackId
            : this.listenOverride ? this.listenOverride.has(track.id) : !track.mute;
        track.gainNode.gain.value = on ? Math.pow(10, track.gain / 20) : 0;
        this._sendNativeMix(track);
    }

    /**
     * 練習画面の「聴く」を決める（null で外す）。トラックのミュート・ソロは書き換えない。
     * 再生中なら、いまの位置から鳴らし直す。
     * @param trackIds - 鳴らすトラックの ID
     */
    setListenOverride(trackIds: number[] | null): void {
        this.listenOverride = trackIds ? new Set(trackIds) : null;
        for (const track of this.tracks) this.applyTrackGain(track);
        this.restartIfPlaying();
    }

    /**
     * トラックのパン位置を更新する。
     * @param trackId - 対象トラック ID
     * @param pan - パン値（-1.0=左, 0=中央, 1.0=右）
     */
    updateTrackPan(trackId: number | string, pan: number): void {
        const track = this.getTrack(trackId);
        if (!track) return;
        track.pan = pan;
        track.panNode.pan.value = pan;
        this._sendNativeMix(track);
    }

    /**
     * トラックのミュート状態をトグルする。
     * @param trackId - 対象トラック ID
     * @returns ミュート後の状態（true=ミュート中）、トラックが存在しない場合は undefined
     */
    toggleMute(trackId: number | string): boolean | undefined {
        const track = this.getTrack(trackId);
        if (!track) return;
        track.mute = !track.mute;
        this.applyTrackGain(track);
        return track.mute;
    }

    /**
     * ローカルファイルをデコードしてトラックにクリップを追加する。
     * @param trackId - 追加先トラック ID
     * @param file - 音声ファイル（WAV/MP3 等）
     * @param offsetSec - タイムライン上の開始位置（秒、デフォルト 0）
     * @returns 追加した Clip、トラックが存在しない場合は undefined
     */
    async addClipFromFile(trackId: number | string, file: File, offsetSec: number = 0): Promise<Clip | undefined> {
        this.init();
        const track = this.getTrack(trackId);
        if (!track) return;
        const arrayBuf = await file.arrayBuffer();
        const buffer = await this.ctx!.decodeAudioData(arrayBuf);
        // プロジェクトの保存は、デコードし直した音ではなく元のファイルを入れる (lib/audio-sources.ts)
        rememberSource(buffer, file, file.name);
        const clip: Clip = { buffer, offset: offsetSec, name: file.name, duration: buffer.duration };
        track.clips.push(clip);
        this._syncNativeClips();
        return clip;
    }

    /**
     * URL から音声をフェッチ・デコードしてトラックにクリップを追加する。
     * @param trackId - 追加先トラック ID
     * @param url - 音声ファイルの URL
     * @param name - クリップ名（省略時は "clip"）
     * @param offsetSec - タイムライン上の開始位置（秒、デフォルト 0）
     * @returns 追加した Clip、トラックが存在しない場合は undefined
     */
    async addClipFromUrl(trackId: number | string, url: string, name?: string, offsetSec: number = 0): Promise<Clip | undefined> {
        this.init();
        const track = this.getTrack(trackId);
        if (!track) return;
        const resp = await apiFetch(url);
        const arrayBuf = await resp.arrayBuffer();
        // decodeAudioData は渡した ArrayBuffer を使えなくするので、元のバイト列は先に写しておく
        const original = new Blob([arrayBuf]);
        const buffer = await this.ctx!.decodeAudioData(arrayBuf);
        rememberSource(buffer, original, decodeURIComponent(url.split('?')[0].split('/').pop() || name || 'clip'));
        const clip: Clip = { buffer, offset: offsetSec, name: name || 'clip', duration: buffer.duration };
        track.clips.push(clip);
        this._syncNativeClips();
        return clip;
    }

    /**
     * デコード済み AudioBuffer をそのままトラックにクリップとして追加する。
     * @param trackId - 追加先トラック ID
     * @param audioBuffer - デコード済みバッファ
     * @param name - クリップ名（省略時は "clip"）
     * @param offsetSec - タイムライン上の開始位置（秒、デフォルト 0）
     * @returns 追加した Clip、トラックが存在しない場合は undefined
     */
    async addClipFromBuffer(trackId: number | string, audioBuffer: AudioBuffer, name?: string, offsetSec: number = 0): Promise<Clip | undefined> {
        const track = this.getTrack(trackId);
        if (!track) return;
        const clip: Clip = { buffer: audioBuffer, offset: offsetSec, name: name || 'clip', duration: audioBuffer.duration };
        track.clips.push(clip);
        this._syncNativeClips();
        return clip;
    }

    /**
     * タイムライン上のクリップ開始位置を変更する（0 秒未満にはならない）。
     * @param trackId - 対象トラック ID
     * @param clipIndex - クリップのインデックス
     * @param newOffset - 新しい開始位置（秒）
     */
    moveClip(trackId: number | string, clipIndex: number, newOffset: number): void {
        const track = this.getTrack(trackId);
        if (!track || !track.clips[clipIndex]) return;
        track.clips[clipIndex].offset = Math.max(0, newOffset);
    }

    /**
     * トラックから指定インデックスのクリップを削除する。
     * @param trackId - 対象トラック ID
     * @param clipIndex - 削除するクリップのインデックス
     */
    removeClip(trackId: number | string, clipIndex: number): void {
        const track = this.getTrack(trackId);
        if (!track) return;
        track.clips.splice(clipIndex, 1);
        this._syncNativeClips();
    }

    /**
     * そのトラックで鳴らすノートを返す。ふつうは打ち込み（`pianoNotes`）。
     *
     * MIDI ファイルからお手本として読み込んだトラック（`MIDI_PART`）は、打ち込みが空のあいだ、
     * お手本のノートを鳴らす。パート分離で作ったパートは、パートの音声（クリップ）がお手本の音になるが、
     * MIDI のお手本には音声が無いので、鳴らさないと、お手本を耳で確かめられない。
     * 再生・区間ループ・書き出し・曲の長さの計算が、どれもこれを使う（聴く音と書き出す音を食い違わせない）。
     * @param track - 対象のトラック
     * @returns 鳴らすノート
     */
    soundingNotes(track: Track): PianoNote[] {
        if (track.pianoNotes && track.pianoNotes.length > 0) return track.pianoNotes;
        if (track.role === 'part' && track.part === MIDI_PART && track.referenceNotes) return track.referenceNotes;
        return track.pianoNotes || [];
    }

    /**
     * いま鳴らすトラックを返す。ミュートしたトラックは鳴らさず、ソロにしたトラックが
     * 1 本でも在れば、ソロのトラックだけを鳴らす。
     *
     * 再生と書き出しの両方がこれを使う。別々に判定すると、聴いている音と書き出した音が食い違う
     * (以前は、書き出しだけがソロを無視していた)。練習画面の「聴く」は、再生だけに効く (`playbackTracks`)。
     * @returns 鳴らすトラックの一覧
     */
    audibleTracks(): Track[] {
        const hasSolo = this.tracks.some(t => t.solo);
        return this.tracks.filter(t => !t.mute && (!hasSolo || t.solo));
    }

    /** 再生で鳴らすトラック。練習画面の「聴く」が在ればそれに、無ければミュートとソロに従う。 */
    playbackTracks(): Track[] {
        const override = this.listenOverride;
        return override ? this.tracks.filter(t => override.has(t.id)) : this.audibleTracks();
    }

    /**
     * 全トラックを再生する。ソロ/ミュート状態を考慮してスケジューリングする。
     * @param fromSec - 再生開始位置（秒）。null の場合は現在の playOffset を使用
     */
    play(fromSec: number | null = null, options: { countIn?: boolean } = {}): void {
        this.init();
        if (this.isPlaying) this.stop();
        if (fromSec !== null) this.playOffset = fromSec;
        this.soloTrackId = null;
        for (const track of this.tracks) this.applyTrackGain(track);
        if (this.usesNativeAudio()) {
            this._playNative(null, options.countIn !== false);
            return;
        }
        // 録音前のカウント。鳴らし直し (シーク、区間や速度の変更) では入れない
        const lead = options.countIn === false ? 0 : this._beginCountIn();
        if (this.loopRange && loopLength(this.loopRange) > 0.05) {
            this._playLoop(this.loopRange, lead);
            return;
        }
        this.startTime = this.ctx!.currentTime + lead;
        this.isPlaying = true;
        this.soloTrackId = null;
        this.activeSources = [];

        for (const track of this.playbackTracks()) {
            this._scheduleTrack(track);
        }
        if (this.metronomeEnabled) this._startMetronome();
    }

    /**
     * Rust の engine で再生を始める。曲の内容（ノート・クリップ・音量・鳴らすトラック）は、いまの時点のものを渡す。
     * 区間ループ・速度・録音前のカウント・メトロノームの決まりは、Web Audio の再生と同じ:
     * トラック単体の再生では、区間ループ・速度・カウントは効かない。
     *
     * @param single - トラック単体の再生なら、そのトラック ID。ふつうの再生なら null
     * @param countIn - 録音前のカウントを入れてよいか（鳴らし直しでは入れない）
     */
    private _playNative(single: number | null, countIn: boolean): void {
        const loop = single === null && this.loopRange && loopLength(this.loopRange) > 0.05 ? { ...this.loopRange } : null;
        if (loop) this.playOffset = clampToLoop(this.playOffset, loop);
        const beats = single === null && countIn ? Math.max(0, Math.floor(this.countInBeats)) : 0;
        this.isPlaying = true;
        this.soloTrackId = single;
        this.activeSources = [];
        // 再生 1 回ごとの印 (PracticeView が録音の記録を分けるのに使う)。Rust で鳴らすときは AudioContext の時計が
        // 止まっていることもあるので、再生のたびに必ず変わる値にする
        this.startTime = Math.max(this.ctx!.currentTime, this.startTime + 0.001);
        const playing = this.playbackTracks();
        this.nativePlayback = nativeAudio.play({
            bpm: this.bpm,
            beatsPerBar: this.beatsPerBar,
            offsetSec: this.gridOffset,
            tracks: this.tracks.map((t) => ({
                id: t.id, gainDb: t.gain, pan: t.pan, audible: this._nativeAudible(t, playing),
                notes: this.soundingNotes(t), clips: t.clips,
                ...(t.instrumentId ? { instrumentId: t.instrumentId } : {}),
                // ドラムのトラックのノートは、Rust の側でも種類ごとの音で鳴らす (Web Audio の drumVoiceOf と同じ判定)
                drums: isDrumTrack(t, (id) => this.getTrack(id)),
            })),
            fromSec: this.playOffset,
            loop,
            rate: loop ? this.effectiveRate() : 1,
            stretched: this.stretched,
            // カウントの 1 拍の長さには、速度を掛けない (Web Audio の再生と同じ)
            countIn: beats > 0 ? { beats, beatSec: 60 / this.bpm } : null,
            metronome: this.metronomeEnabled,
        });
    }

    /** Rust の engine で再生していたら止める（停止と一時停止のどちらも。位置はこちらが持つ）。 */
    private _stopNative(): void {
        if (!this.nativePlayback) return;
        this.nativePlayback = null;
        nativeAudio.stop();
    }

    /** いま効いている速度。区間ループが無ければ 1（速度は区間の中でだけ効く）。 */
    effectiveRate(): number {
        return this.loopRange && this.tempoRate > 0 ? this.tempoRate : 1;
    }

    /**
     * 区間ループで再生する。1 周ずつ、鳴らす時刻 (AudioContext の時計) をサンプル単位で決めて先に用意しておく
     * (LOOP_LOOKAHEAD 秒ぶん)。周のつなぎ目に隙間ができない。用意するのは見回り (100ms ごと) のときだけで、
     * 1 周ぶんの音源の数はクリップとノートの数だけなので、CPU はほとんど使わない。
     *
     * AudioBufferSourceNode の `loop` (音声そのものの繰り返し) を使わないのは、ノート (オシレータ) と
     * メトロノームも同じ周で繰り返す必要があり、区間の途中から始まるクリップも扱うため。
     */
    _playLoop(loop: LoopRange, lead = 0): void {
        const ctx = this.ctx!;
        const rate = this.effectiveRate();
        this.playOffset = clampToLoop(this.playOffset, loop);
        // 少しだけ先から鳴らす (いまの時刻に置くと、最初の数ミリ秒が欠けて、2 周目からの時刻とずれる)。
        // 録音前のカウントが在るときは、カウントが終わる時刻から鳴らす
        const startWhen = ctx.currentTime + Math.max(0.03, lead);
        this.startTime = startWhen;
        this.isPlaying = true;
        this.soloTrackId = null;
        this.activeSources = [];
        const playback: LoopPlayback = {
            loop: { ...loop }, startPos: this.playOffset, startWhen, rate, next: 0, tracks: this.playbackTracks(), timer: null,
        };
        this.loopPlayback = playback;
        this._fillLoop(playback);
        playback.timer = setInterval(() => this._fillLoop(playback), LOOP_TICK_MS);
    }

    /** 区間ループの、先に鳴らしておく周を用意する (LOOP_LOOKAHEAD 秒先まで)。 */
    _fillLoop(playback: LoopPlayback): void {
        if (this.loopPlayback !== playback || !this.ctx) return;
        const horizon = this.ctx.currentTime + LOOP_LOOKAHEAD;
        // 1 回の見回りで用意する周の数に上限を置く (極端に短い区間で止まらなくならないように)
        for (let guard = 0; guard < 64; guard++) {
            const segment = loopSegment(playback.loop, playback.startPos, playback.startWhen, playback.rate, playback.next);
            if (playback.next > 0 && segment.when > horizon) break;
            this._scheduleSegment(playback, segment);
            playback.next += 1;
        }
    }

    /** 1 周ぶんの音 (クリップ・ノート・メトロノーム) を用意する。 */
    _scheduleSegment(playback: LoopPlayback, segment: LoopSegment): void {
        const { rate, loop } = playback;
        const stepSec = stepSeconds(this);
        for (const t of playback.tracks) {
            if (rate === 1) {
                for (const clip of t.clips) {
                    // 縮めたクリップは、見えている範囲だけを鳴らす。フェードは、クリップの中の位置で決まる
                    const audioStart = audioStartOf(clip);
                    const part = clipInSegment(segment, clip.offset, playLength(clip), audioStart);
                    if (part) this._startLoopSource(t, clip.buffer, part.when, part.offset, part.duration, { clip, into: part.offset - audioStart });
                }
            } else {
                // 速度を変えたときは、高さを変えずに伸ばした音声を鳴らす。伸ばした音声が無いトラックのクリップは鳴らさない
                // (そのまま鳴らすと、ノートとずれる。練習画面は、用意できるまで速度を 1 にしておく)
                const s = this.stretched;
                if (s && s.trackId === t.id && s.rate === rate && Math.abs(s.start - loop.start) < 1e-6 && Math.abs(s.end - loop.end) < 1e-6) {
                    this._startLoopSource(t, s.buffer, segment.when, (segment.from - loop.start) / rate, segment.duration);
                }
            }
            for (const n of this.soundingNotes(t)) {
                const start = this.gridOffset + n.step * stepSec;
                const part = noteInSegment(segment, rate, start, n.length * stepSec);
                if (part) this._startLoopNote(t, n, part.when, part.duration, part.partial);
            }
        }
        if (this.metronomeEnabled) {
            for (const beat of beatsInSegment(segment, this.gridOffset, 60 / this.bpm, this.beatsPerBar)) {
                this._playClick(segment.when + (beat.at - segment.from) / rate, beat.downbeat ? 1500 : 1000);
            }
        }
    }

    /**
     * 区間ループの音声を 1 つ鳴らす。つなぎ目で、ぷつっと鳴らないよう、頭と終わりをごく短く上げ下げする。
     * クリップにフェードが在れば、それも掛ける（つなぎ目の上げ下げと、クリップのフェードの両方が効く）。
     * @param faded - クリップと、その頭から数えた鳴らし始めの位置（秒）。伸ばした音声（フェードは焼き込み済み）では渡さない
     */
    _startLoopSource(track: Track, buffer: AudioBuffer, when: number, offset: number, duration: number, faded?: { clip: Clip; into: number }): void {
        const ctx = this.ctx!;
        if (duration <= 0) return;
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        const fade = ctx.createGain();
        const edge = Math.min(LOOP_FADE, duration / 4);
        fade.gain.setValueAtTime(0, when);
        fade.gain.linearRampToValueAtTime(1, when + edge);
        fade.gain.setValueAtTime(1, when + duration - edge);
        fade.gain.linearRampToValueAtTime(0, when + duration);
        if (faded) this._connectClipSource(ctx, source, faded.clip, faded.into, duration, when, fade);
        else source.connect(fade);
        fade.connect(track.panNode);
        source.start(when, Math.max(0, offset), duration);
        this._trackSource(source);
    }

    /**
     * ドラムのトラックのノートなら、鳴らす音の種類を返す。ドラムのトラックでない、またはドラムの行でない高さなら
     * null（これまでどおり三角波で鳴らす）。再生・区間ループ・書き出しが、どれもこれで決める。
     */
    drumVoiceOf(track: Track, n: Pick<PianoNote, 'note' | 'octave'>): DrumVoice | null {
        if (track.instrumentId) return null;
        const row = drumRowOfNote(n);
        return row && isDrumTrack(track, (id) => this.getTrack(id)) ? row.voice : null;
    }

    /** 区間ループのノートを 1 つ鳴らす (エンベロープは、ふだんの再生と同じ)。 */
    _startLoopNote(track: Track, n: PianoNote, when: number, duration: number, partial: boolean): void {
        const ctx = this.ctx!;
        const voice = this.drumVoiceOf(track, n);
        if (voice) {
            // ドラムは打った瞬間の音。頭を過ぎたノート (周の途中から始まるもの) は鳴らさない
            if (partial || duration <= 0) return;
            for (const source of playDrum(ctx, track.panNode, voice, when, noteLevel(n.velocity))) this._trackSource(source);
            return;
        }
        const freq = NOTE_FREQ[`${n.note}${n.octave}`];
        if (!freq || duration <= 0) return;
        const attack = partial ? 0 : 0.01;
        const release = Math.min(0.15, duration * 0.3);
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = freq;
        const level = noteLevel(n.velocity);
        gain.gain.setValueAtTime(partial ? level : 0, when);
        if (!partial) gain.gain.linearRampToValueAtTime(level, when + attack);
        gain.gain.setValueAtTime(level, when + Math.max(attack, duration - release));
        gain.gain.linearRampToValueAtTime(0, when + duration);
        osc.connect(gain);
        gain.connect(track.panNode);
        osc.start(when);
        osc.stop(when + duration + 0.01);
        this._trackSource(osc);
    }

    /**
     * クリップの音源を、行き先につなぐ。フェードが掛かる範囲を鳴らすときは、あいだに音量の上げ下げを挟む。
     * 掛からないとき (フェードの無いクリップ、フェードの外だけを鳴らすとき) は、これまでどおり直につなぐ。
     *
     * ふだんの再生・区間ループ・書き出しが、どれもこれを使う (聴く音と書き出す音を食い違わせない)。
     * @param into - クリップの頭から数えた、鳴らし始めの位置 (秒)。再生の途中から鳴らすときは、フェードの途中の音量から始まる
     * @param length - 鳴らす長さ (秒)
     * @param when - 鳴らし始める時刻 (その AudioContext の時計)
     */
    _connectClipSource(ctx: BaseAudioContext, source: AudioBufferSourceNode, clip: Clip, into: number, length: number, when: number, destination: AudioNode): void {
        const envelope = fadeEnvelope(clip, into, into + length);
        if (!envelope) { source.connect(destination); return; }
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(envelope[0].gain, when);
        for (const point of envelope.slice(1)) gain.gain.linearRampToValueAtTime(point.gain, when + point.at);
        source.connect(gain);
        gain.connect(destination);
    }

    /** 鳴らした音源を覚えておき (止めるとき用)、鳴り終わったら忘れる (長く回しても溜めない)。 */
    _trackSource(source: AudioBufferSourceNode | OscillatorNode): void {
        this.activeSources.push(source);
        source.onended = () => {
            const i = this.activeSources.indexOf(source);
            if (i >= 0) this.activeSources.splice(i, 1);
        };
    }

    /** 区間ループの見回りを止める。 */
    _stopLoop(): void {
        if (this.loopPlayback?.timer) clearInterval(this.loopPlayback.timer);
        this.loopPlayback = null;
    }

    /**
     * 区間ループで、いま何周目か (0 始まり)。区間ループで再生していなければ null。
     * MIDI のリアルタイム録音が、1 周ごとに記録を分けるのに使う。
     */
    getLoopPass(): number | null {
        if (this.isPlaying && this.nativePlayback) {
            return this.nativePlayback.loop ? nativeAudio.position(this.nativePlayback).pass : null;
        }
        const p = this.loopPlayback;
        if (!this.isPlaying || !p || !this.ctx) return null;
        return loopPosition(p.loop, p.startPos, p.rate, Math.max(0, this.ctx.currentTime - p.startWhen)).pass;
    }

    /**
     * 再生中なら、いまの位置から鳴らし直す。区間ループ・速度・「聴く」を変えたときに使う。
     */
    restartIfPlaying(): void {
        if (!this.isPlaying || this.soloTrackId !== null) return;
        const position = this.getCurrentTime();
        this.stop();
        this.playOffset = position;
        this.play(null, { countIn: false });
    }

    /**
     * 録音前のカウントを鳴らす。`countInBeats` が 0 なら何もしない。
     *
     * カウントは 1 拍ごとのクリック (最初の 1 つだけ高い音)。再生そのものは、カウントが終わる時刻に
     * 始まるよう、音の時計 (AudioContext) の上で先に予約する。タイマーで待ってから始めると、
     * 最後のクリックから 1 拍目までの間隔が、数十ミリ秒ずれる。
     * @returns カウントの長さ（秒）。再生の始まりを、このぶんだけ後ろにずらす
     */
    _beginCountIn(): number {
        const beats = Math.max(0, Math.floor(this.countInBeats));
        if (beats === 0 || !this.ctx) return 0;
        const beatSec = 60 / this.bpm;
        // いまの時刻ちょうどに置くと最初のクリックの頭が欠けるので、少しだけ先から始める
        const first = this.ctx.currentTime + 0.03;
        for (let i = 0; i < beats; i++) this.countInClicks.push(this._playClick(first + i * beatSec, i === 0 ? 1500 : 1000));
        const lead = 0.03 + beats * beatSec;
        this.countInUntil = this.ctx.currentTime + lead;
        return lead;
    }

    /** 録音前のカウントをやめる (まだ鳴っていないクリックを止める)。 */
    _stopCountIn(): void {
        for (const click of this.countInClicks) {
            try { click.stop(); } catch (_e) { /* 既に鳴り終わっている */ }
        }
        this.countInClicks = [];
        this.countInUntil = 0;
    }

    /** 録音前のカウントの最中か (再生は始めたが、まだ曲は進んでいない)。 */
    isCountingIn(): boolean {
        if (this.nativePlayback) return this.isPlaying && nativeAudio.position(this.nativePlayback).countingIn;
        return this.isPlaying && !!this.ctx && this.ctx.currentTime < this.countInUntil;
    }

    /**
     * 音が耳に届くまでの遅れ (秒)。ブラウザが知らせる値 (出力の遅れ + 処理の遅れ)。知らせない環境では 0。
     * MIDI 入力のリアルタイム録音が、弾いた位置を前へ戻すのに使う (聞こえた音に合わせて弾くと、
     * そのぶんだけ再生位置より遅れて届くため)。
     *
     * Rust の engine で鳴らすときは、Rust が開いた出力デバイスの値 (開き終わるまでは、ブラウザの値。`audioReady()`)。
     */
    outputLatencySec(): number {
        if (this.usesNativeAudio()) {
            const native = nativeAudio.outputLatencySec();
            if (native !== null) return native;
        }
        const ctx = this.ctx as (AudioContext & { outputLatency?: number }) | null;
        if (!ctx) return 0;
        const total = (Number(ctx.outputLatency) || 0) + (Number(ctx.baseLatency) || 0);
        return Number.isFinite(total) && total > 0 ? total : 0;
    }

    /**
     * 区間ループを決める (null で外す)。再生中なら、いまの位置 (区間の外なら区間の頭) から鳴らし直す。
     * @param range - 区間 (曲の時刻、秒)
     */
    setLoopRange(range: LoopRange | null): void {
        const same = (range === null && this.loopRange === null)
            || (range !== null && this.loopRange !== null && range.start === this.loopRange.start && range.end === this.loopRange.end);
        if (same) return;
        this.loopRange = range ? { start: range.start, end: range.end } : null;
        this.restartIfPlaying();
    }

    /**
     * 速度と、伸ばした音声を決める。再生中なら、いまの位置から鳴らし直す。
     * @param rate - 速度 (1 = そのまま)
     * @param stretched - 速度に合わせて伸ばした音声 (無ければ null)
     */
    setTempo(rate: number, stretched: StretchedAudio | null): void {
        if (rate === this.tempoRate && stretched === this.stretched) return;
        this.tempoRate = rate;
        this.stretched = stretched;
        // 伸ばした音声を、先に Rust へ送り始める (前の速度のぶんは捨てる)
        this._syncNativeClips();
        this.restartIfPlaying();
    }

    /**
     * 指定トラック単体を試聴する（ミュート・ソロ・練習の「聴く」は変えず、このトラックだけ鳴らす）。
     * @param trackId - 再生するトラック ID
     * @param fromSec - 再生開始位置（秒）。null の場合は現在の playOffset を使用
     */
    playSingleTrack(trackId: number | string, fromSec: number | null = null): void {
        this.init();
        if (this.isPlaying) this.stop();
        const track = this.getTrack(trackId);
        if (!track) return;
        if (fromSec !== null) this.playOffset = fromSec;
        this.isPlaying = true;
        this.soloTrackId = track.id;
        for (const item of this.tracks) this.applyTrackGain(item);
        if (this.usesNativeAudio()) {
            this._playNative(track.id, false);
            return;
        }
        this.startTime = this.ctx!.currentTime;
        this.isPlaying = true;
        this.soloTrackId = Number(trackId);
        this.activeSources = [];
        this._scheduleTrack(track);
        if (this.metronomeEnabled) this._startMetronome();
    }

    /**
     * トラック内のクリップとピアノノートを AudioContext にスケジュールする。
     * @param track - スケジュール対象の Track
     */
    _scheduleTrack(track: Track): void {
        for (const clip of track.clips) {
            // 鳴らすのは、クリップの見えている範囲のうち、再生位置より後ろ。再生位置がクリップの途中なら、そこから
            const part = clipPortion(clip, this.playOffset);
            if (!part) continue;
            const source = this.ctx!.createBufferSource();
            source.buffer = clip.buffer;
            const when = this.startTime + (part.at - this.playOffset);
            this._connectClipSource(this.ctx!, source, clip, part.into, part.length, when, track.panNode);
            source.start(when, part.bufferOffset, part.length);
            this.activeSources.push(source);
        }
        this._scheduleTrackNotes(track);
    }

    /**
     * トラックのピアノノートをオシレータでスケジュールする。
     * アタック/サステイン/リリースによるエンベロープを適用する。
     * @param track - ノートをスケジュールするトラック
     */
    _scheduleTrackNotes(track: Track): void {
        const notes = this.soundingNotes(track);
        if (notes.length === 0) return;
        const stepSec = stepSeconds(this);
        for (const n of notes) {
            const freq = NOTE_FREQ[`${n.note}${n.octave}`];
            if (!freq) continue;
            const noteStart = this.gridOffset + n.step * stepSec;
            const noteDur = n.length * stepSec;
            const relStart = noteStart - this.playOffset;
            if (relStart + noteDur <= 0) continue;

            // ドラムのトラックのノートは、種類ごとの音で鳴らす (lib/drum-sound.ts)。打った瞬間の音なので、
            // 再生位置がノートの頭を過ぎていたら鳴らさない
            const voice = this.drumVoiceOf(track, n);
            if (voice) {
                // (ちょうどノートの頭から再生したときに、丸めの誤差で落とさないよう、ごく小さな幅を許す)
                if (relStart > -0.005) this.activeSources.push(...playDrum(this.ctx!, track.panNode, voice, this.startTime + Math.max(0, relStart), noteLevel(n.velocity)));
                continue;
            }

            const attack = 0.01;
            const release = Math.min(0.15, noteDur * 0.3);
            const sustainDur = Math.max(0, noteDur - attack - release);

            const osc = this.ctx!.createOscillator();
            const gain = this.ctx!.createGain();
            osc.type = 'triangle';
            osc.frequency.value = freq;
            gain.gain.setValueAtTime(0, this.ctx!.currentTime);
            osc.connect(gain);
            gain.connect(track.panNode);

            const level = noteLevel(n.velocity);
            // 鳴らす時刻は、再生の始まり (startTime) から数える。ふだんは「いま」と同じだが、
            // 録音前のカウントが在るときは、カウントのぶんだけ先になる
            if (relStart >= 0) {
                const when = this.startTime + relStart;
                gain.gain.setValueAtTime(0, when);
                gain.gain.linearRampToValueAtTime(level, when + attack);
                gain.gain.setValueAtTime(level, when + attack + sustainDur);
                gain.gain.linearRampToValueAtTime(0, when + noteDur);
                osc.start(when);
                osc.stop(when + noteDur + 0.01);
            } else {
                const elapsed = -relStart;
                const remaining = noteDur - elapsed;
                if (remaining <= 0) continue;
                const when = this.startTime;
                gain.gain.setValueAtTime(level, when);
                gain.gain.setValueAtTime(level, when + Math.max(0, remaining - release));
                gain.gain.linearRampToValueAtTime(0, when + remaining);
                osc.start(when);
                osc.stop(when + remaining + 0.01);
            }
            this.activeSources.push(osc);
        }
    }

    /**
     * 再生を停止し、再生位置を先頭（0 秒）に戻す。
     * アクティブな全ソースノードを停止する。
     */
    stop(): void {
        this._stopNative();
        this._stopLoop();
        this._stopCountIn();
        this.isPlaying = false;
        this.soloTrackId = null;
        for (const src of this.activeSources) {
            try { src.stop(); } catch (_e) { /* 既に停止済み */ }
        }
        this.activeSources = [];
        this._stopMetronome();
        for (const track of this.tracks) this.applyTrackGain(track);
        this.playOffset = 0;
    }

    /**
     * 現在の再生位置（秒）を返す。再生中でなければ null。
     * MIDI 入力のリアルタイム録音が、鍵盤を押した位置を知るために使う。
     */
    getPlayPosition(): number | null {
        if (!this.isPlaying || !this.ctx) return null;
        // 録音前のカウントの間は、まだ録らない
        if (this.isCountingIn()) return null;
        return this.getCurrentTime();
    }

    /**
     * 再生位置を移す。再生中なら、その位置から鳴らし直す（トラック単体の再生なら、そのトラックを）。
     * シークバー、カルテやガイドの小節、差分チェックの指摘からの移動が使う。
     * @param sec - 移る先（秒）。0 未満は 0 にする
     */
    seek(sec: number): void {
        const target = Math.max(0, sec);
        const wasPlaying = this.isPlaying, wasSolo = this.soloTrackId;
        if (wasPlaying) this.stop();
        this.playOffset = target;
        if (wasPlaying) {
            if (wasSolo != null) this.playSingleTrack(wasSolo);
            else this.play(null, { countIn: false });
        }
    }

    /**
     * 鍵盤を押している間だけ音を鳴らす（MIDI 入力のモニター用）。
     * `liveNoteOff` を呼ぶまで鳴り続ける。同じ高さをもう一度呼ぶと鳴らし直す。
     * @param pitch - MIDI ノート番号（60 = C4）
     * @param velocity - 強さ（1〜127）
     * @param options.drums - ドラムのトラックに向けて弾いているか。true で、ドラムの行の高さは、種類ごとの音を
     *   1 回鳴らす（再生と同じ音。打った瞬間の音なので、`liveNoteOff` を待たずに鳴り終わる）。ほかの高さは、これまでどおり
     */
    liveNoteOn(pitch: number, velocity = DEFAULT_VELOCITY, options: { drums?: boolean; trackId?: number | null; instrumentId?: string | null } = {}): LiveNoteHandle {
        this.init();
        // 楽器を直接指定したら (「弾く」画面)、トラックの楽器より優先する
        const instrumentId = options.instrumentId !== undefined ? options.instrumentId ?? undefined
            : options.trackId != null ? this.getTrack(options.trackId)?.instrumentId : undefined;
        const handle = { voiceId: this.nextLiveVoice++, instrumentId };
        if (this.usesNativeAudio()) {
            if (this.liveInstrumentId !== instrumentId) {
                nativeAudio.liveAllOff();
                this.nativeHeld.clear();
                this.liveInstrumentId = instrumentId;
            }
            const drum = options.drums && !instrumentId ? drumRowOfPitch(pitch) : null;
            if (drum) {
                // ドラムの音は打った瞬間の音。Rust の側で 1 回鳴らし、押したままの音としては持たない (Web Audio と同じ)
                if (this.nativeHeld.delete(pitch)) nativeAudio.liveNote(pitch, 0);
                nativeAudio.liveNote(pitch, velocity, drum.voice);
                return handle;
            }
            // 同じ高さをもう一度押したら、Rust の側で鳴らし直す
            this.nativeHeld.set(pitch, { ...handle, velocity });
            nativeAudio.liveNote(pitch, velocity, undefined, instrumentId);
            return handle;
        }
        const ctx = this.ctx!;
        // 同じ高さを弾き直したら、ペダルで残していた音も含めて、前の音をすぐ止める
        this.liveSustained.delete(pitch);
        this._releaseLiveVoice(pitch);
        const row = options.drums && !instrumentId ? drumRowOfPitch(pitch) : null;
        if (row) {
            playDrum(ctx, this._liveOut(), row.voice, ctx.currentTime, noteLevel(velocity));
            return handle;
        }
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.value = 440 * Math.pow(2, (pitch - 69) / 12);
        // 録って再生したときと同じ音量で鳴らす
        const level = noteLevel(velocity);
        gain.gain.setValueAtTime(0, ctx.currentTime);
        gain.gain.linearRampToValueAtTime(level, ctx.currentTime + 0.005);
        osc.connect(gain);
        gain.connect(this._liveOut());
        osc.start();
        this.liveVoices.set(pitch, { osc, gain });
        return handle;
    }

    /** 鍵盤の試聴を通す先（Web Audio）。音量の部品を、最初に使うときに作る。 */
    private _liveOut(): AudioNode {
        if (!this.liveGainNode && this.ctx && this.masterGain) {
            this.liveGainNode = this.ctx.createGain();
            this.liveGainNode.gain.value = this.liveGainValue;
            this.liveGainNode.connect(this.masterGain);
        }
        return this.liveGainNode ?? this.masterGain!;
    }

    /**
     * `liveNoteOn` で鳴らした音を止める。鳴っていなければ何もしない。
     * @param pitch - MIDI ノート番号
     */
    liveNoteOff(pitch: number, handle?: LiveNoteHandle): void {
        const held = this.nativeHeld.get(pitch);
        if (held) {
            if (handle && handle.voiceId !== held.voiceId) return;
            this.nativeHeld.delete(pitch);
            if (this.usesNativeAudio()) nativeAudio.liveNote(pitch, 0, undefined, held.instrumentId);
            return;
        }
        if (!this.liveVoices.has(pitch)) return;
        // ペダルを踏んでいるあいだは、離しても鳴らし続ける (ペダルを離したときに止める)
        if (this.liveSustain) { this.liveSustained.add(pitch); return; }
        this._releaseLiveVoice(pitch);
    }

    /** Web Audio の試聴の音を、ペダルを見ずに止める。 */
    private _releaseLiveVoice(pitch: number): void {
        const voice = this.liveVoices.get(pitch);
        if (!voice || !this.ctx) return;
        this.liveVoices.delete(pitch);
        const now = this.ctx.currentTime;
        // ぷつっという音が出ないよう、短く減衰させてから止める
        voice.gain.gain.setValueAtTime(voice.gain.gain.value, now);
        voice.gain.gain.linearRampToValueAtTime(0, now + 0.05);
        try { voice.osc.stop(now + 0.06); } catch { /* 既に停止済み */ }
    }

    /** `liveNoteOn` で鳴らしている音をすべて止める。 */
    liveAllNotesOff(): void {
        this.liveInstrumentId = undefined;
        if (this.nativeHeld.size > 0) {
            this.nativeHeld.clear();
            if (this.usesNativeAudio()) nativeAudio.liveAllOff();
        }
        this.liveSustained.clear();
        for (const pitch of Array.from(this.liveVoices.keys())) this._releaseLiveVoice(pitch);
    }

    /**
     * 鍵盤の試聴のサステインペダル。踏んでいるあいだに離した鍵は、ペダルを離すまで鳴り続ける。
     * 曲の音には効かない。デスクトップ版は Rust が、ブラウザは Web Audio のここで持つ。
     * @param down - 踏んでいるか（向きを逆にする設定は、呼ぶ側で通してから渡す）
     */
    livePedal(down: boolean): void {
        if (this.liveSustain === down) return;
        this.liveSustain = down;
        if (this.usesNativeAudio()) nativeAudio.livePedal(down);
        if (down) return;
        for (const pitch of [...this.liveSustained]) {
            this.liveSustained.delete(pitch);
            this._releaseLiveVoice(pitch);
        }
    }

    /** いまサステインペダルを踏んでいるか。 */
    isLivePedalDown(): boolean {
        return this.liveSustain;
    }

    /**
     * 鍵盤の試聴の音量（倍率。0〜4）。曲の音には効かない。「弾く」画面の音量。
     * @param gain - 倍率（1 が既定）
     */
    setLiveGain(gain: number): void {
        const value = Math.max(0, Math.min(4, Number.isFinite(gain) ? gain : 1));
        if (value === this.liveGainValue) return;
        this.liveGainValue = value;
        if (this.liveGainNode) this.liveGainNode.gain.value = value;
        if (this.usesNativeAudio()) nativeAudio.liveGain(value);
    }

    /**
     * 音の遅れの設定（デスクトップ版。出力を、その長さのバッファで開き直す）。再生は止める。
     * 開き直したあとの遅れの見積もり（秒）を返す。ブラウザでは何もせず null。
     */
    async setLatencyMode(mode: LatencyMode): Promise<number | null> {
        if (!this.usesNativeAudio()) return null;
        // 再生位置 (カーソル) は保つ
        if (this.isPlaying) this.pause();
        this.liveAllNotesOff();
        return nativeAudio.setLatency(mode);
    }

    /** 頼んだバッファの長さ（フレーム。デスクトップ版）。分からなければ null。 */
    outputBufferFrames(): number | null {
        return this.usesNativeAudio() ? nativeAudio.bufferFrames() : null;
    }

    /**
     * MIDI 鍵盤を、画面を通さずに音のエンジンへつなぐ（デスクトップ版の「弾く」画面）。null で切る。
     * つないだら true（つないでいるあいだ、MIDI 鍵盤の音を画面で鳴らしてはいけない）。ブラウザでは false。
     * 楽器を用意できないときは失敗する。
     */
    async liveThru(config: LiveThruConfig | null): Promise<boolean> {
        if (!this.usesNativeAudio()) return false;
        if (config) this.liveInstrumentId = config.instrumentId ?? undefined;
        await nativeAudio.liveThru(config);
        return config !== null;
    }

    /**
     * 再生を一時停止し、現在の再生位置を playOffset に保存する。
     * 再度 play() を呼ぶと同位置から再開できる。
     */
    pause(): void {
        if (!this.isPlaying) return;
        this.playOffset = this.getCurrentTime();
        this._stopNative();
        this._stopLoop();
        this._stopCountIn();
        this.isPlaying = false;
        for (const src of this.activeSources) {
            try { src.stop(); } catch (_e) { /* 既に停止済み */ }
        }
        this.activeSources = [];
        this._stopMetronome();
        for (const track of this.tracks) this.applyTrackGain(track);
    }

    /**
     * 現在の再生位置を秒単位で返す。
     * @returns 再生中はリアルタイム位置、停止中は playOffset
     */
    getCurrentTime(): number {
        if (!this.isPlaying) return this.playOffset;
        // Rust の engine で再生しているときは、Rust が知らせる位置から出す (知らせのあいだは、経過時間で補う)
        if (this.nativePlayback) return nativeAudio.position(this.nativePlayback).position;
        const p = this.loopPlayback;
        // 区間ループ中は、区間の終わりで頭に戻る。速度を変えていれば、その速さで進む
        // 再生の始まりより前 (録音前のカウントの間) は、始める位置のまま進めない
        if (p) return loopPosition(p.loop, p.startPos, p.rate, Math.max(0, this.ctx!.currentTime - p.startWhen)).position;
        return this.playOffset + Math.max(0, this.ctx!.currentTime - this.startTime);
    }

    /**
     * 全トラックを通じた総再生時間を返す。
     * @returns 最も遅く終わるクリップ/ノートの終端時刻（秒）
     */
    getTotalDuration(): number {
        let maxEnd = 0;
        const stepSec = stepSeconds(this);
        for (const track of this.tracks) {
            maxEnd = Math.max(maxEnd, this._getTrackEndTime(track, stepSec));
        }
        return maxEnd;
    }

    /**
     * 指定トラックの再生時間を返す。
     * @param trackId - 対象トラック ID
     * @returns トラック内の最終クリップ/ノート終端時刻（秒）。トラックが存在しない場合は 0
     */
    getTrackDuration(trackId: number | string): number {
        const track = this.getTrack(trackId);
        if (!track) return 0;
        const stepSec = stepSeconds(this);
        return this._getTrackEndTime(track, stepSec);
    }

    /**
     * トラック内の全クリップ・ノートの終端時刻の最大値を返す内部メソッド。
     * クリップの終わりは、位置 + 鳴らす長さ（縮めたクリップは、見えている範囲の終わり）。
     * @param track - 対象トラック
     * @param stepSec - 1 ステップの秒数（60 / bpm / 4）。ノートは 1 小節目の位置（gridOffset）から数える
     * @returns 最終終端時刻（秒）
     */
    _getTrackEndTime(track: Track, stepSec: number): number {
        let maxEnd = 0;
        for (const clip of track.clips) {
            maxEnd = Math.max(maxEnd, clip.offset + clip.duration);
        }
        for (const n of this.soundingNotes(track)) {
            maxEnd = Math.max(maxEnd, this.gridOffset + (n.step + n.length) * stepSec);
        }
        return maxEnd;
    }

    /**
     * メトロノームのスケジューリングループを開始する。
     * 50 ms 間隔でビートをルックアヘッドしてクリック音を鳴らす。
     */
    _startMetronome(): void {
        this._stopMetronome();
        // 拍は 1 小節目の 1 拍目 (gridOffset) から数える。それより前 (弱起) の拍も同じ間隔で鳴らす
        const beatSec = 60 / this.bpm;
        const origin = this.gridOffset;
        let nextBeat = origin + Math.ceil((this.playOffset - origin) / beatSec) * beatSec;
        const schedule = (): void => {
            if (!this.isPlaying || !this.metronomeEnabled) return;
            const now = this.getCurrentTime();
            while (nextBeat < now + 0.1) {
                const perBar = Math.max(1, this.beatsPerBar);
                const beatInBar = ((Math.round((nextBeat - origin) / beatSec) % perBar) + perBar) % perBar;
                const freq = beatInBar === 0 ? 1500 : 1000;
                this._playClick(nextBeat - this.playOffset + this.startTime, freq);
                nextBeat += beatSec;
            }
        };
        schedule();
        this.metronomeInterval = setInterval(schedule, 50);
    }

    /** メトロノームのインターバルタイマーを停止・クリアする。 */
    _stopMetronome(): void {
        if (this.metronomeInterval) {
            clearInterval(this.metronomeInterval);
            this.metronomeInterval = null;
        }
    }

    /**
     * 指定タイミングに短いクリック音（サイン波）を再生する。
     * @param when - 再生タイミング（AudioContext の絶対時刻、秒）
     * @param freq - クリック音の周波数（Hz）。拍頭は 1500 Hz、それ以外は 1000 Hz
     */
    _playClick(when: number, freq: number): OscillatorNode {
        const osc = this.ctx!.createOscillator();
        const gain = this.ctx!.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.3, when);
        gain.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
        osc.connect(gain);
        gain.connect(this.ctx!.destination);
        osc.start(when);
        osc.stop(when + 0.05);
        return osc;
    }

    /**
     * マイク入力を開始し、MediaRecorder で録音バッファを蓄積する。
     * @returns マイクの権限取得と録音開始が完了したら resolve する Promise
     */
    async startRecording(): Promise<void> {
        this.init();
        this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        this.mediaRecorder = new MediaRecorder(this.mediaStream);
        this.recordedChunks = [];
        this.mediaRecorder.ondataavailable = (e: BlobEvent) => {
            if (e.data.size > 0) this.recordedChunks.push(e.data);
        };
        this.mediaRecorder.start();
        this.isRecording = true;
    }

    /**
     * 録音を停止し、録音データをデコードして AudioBuffer を返す。
     * @returns デコード済みの録音データを含む AudioBuffer
     * @throws 録った音を読めなかった場合
     */
    stopRecording(): Promise<AudioBuffer> {
        return new Promise((resolve, reject) => {
            this.mediaRecorder!.onstop = async () => {
                this.isRecording = false;
                this.mediaStream!.getTracks().forEach(t => t.stop());
                // 録った音を読めなかったとき (短すぎて空、など) は、待たせたままにせず、失敗として返す
                try {
                    const blob = new Blob(this.recordedChunks, { type: 'audio/webm' });
                    const arrayBuf = await blob.arrayBuffer();
                    const buffer = await this.ctx!.decodeAudioData(arrayBuf);
                    rememberSource(buffer, blob, 'recording.webm');
                    resolve(buffer);
                } catch (e) {
                    reject(e);
                }
            };
            // すでに止まっている録音 (途中でマイクが外れた、など) を止めようとすると、ここで失敗する。
            // 録音中のままにしない (次に押したときに、また止めようとして同じ失敗を繰り返さないように)
            try {
                this.mediaRecorder!.stop();
            } catch (e) {
                this.isRecording = false;
                this.mediaStream?.getTracks().forEach(t => t.stop());
                reject(e);
            }
        });
    }

    /** 導入したピアノを再生と鍵盤の試聴に反映する。画面からの楽器の入口。 */
    async preparePiano(): Promise<boolean> {
        return nativeAudio.preparePiano();
    }

    /** 選んだ楽器を試聴に先読みする。曲の音色は次の再生から変わる。 */
    async prepareInstrument(instrumentId: string): Promise<boolean> {
        this.liveAllNotesOff();
        this.nativeHeld.clear();
        this.liveInstrumentId = instrumentId;
        return nativeAudio.prepareInstrument(instrumentId);
    }

    setTrackInstrument(trackId: number, instrumentId: string | undefined): void {
        const track = this.getTrack(trackId);
        if (!track) return;
        if (instrumentId) track.instrumentId = instrumentId;
        else delete track.instrumentId;
    }

    /** 画面に、実際に用意できた音色と電子音への切り替えを知らせる。 */
    subscribeInstrument = (listener: () => void): (() => void) => nativeAudio.subscribeInstrument(listener);
    instrumentSnapshot = () => nativeAudio.instrumentSnapshot();

    /** 書き出す曲。練習画面の「聴く」や速度には従わず、プロジェクトのミュートとソロに従う。 */
    private _exportRequest(): PlayRequest {
        const audible = new Set(this.audibleTracks().map((t) => t.id));
        return {
            bpm: this.bpm, beatsPerBar: this.beatsPerBar, offsetSec: this.gridOffset,
            tracks: this.tracks.map((t) => ({
                id: t.id, gainDb: t.gain, pan: t.pan, audible: audible.has(t.id),
                notes: this.soundingNotes(t), clips: t.clips,
                ...(t.instrumentId ? { instrumentId: t.instrumentId } : {}),
                drums: isDrumTrack(t, (id) => this.getTrack(id)),
            })),
            fromSec: 0, loop: null, rate: 1, stretched: null, countIn: null, metronome: false,
        };
    }

    /**
     * デスクトップ版は Rust、開発用ブラウザは OfflineAudioContext で全トラックをミックスダウンする。
     * 鳴らすトラックは再生と同じ（ミュートとソロに従う。`audibleTracks`）。
     * @returns ミックス済み AudioBuffer。コンテンツが空の場合は null
     */
    async mixdown(): Promise<AudioBuffer | null> {
        this.init();
        const duration = this.getTotalDuration();
        if (duration === 0) return null;
        if (isDesktop()) {
            const wav = await nativeAudio.render(this._exportRequest());
            return await this.ctx!.decodeAudioData(await wav.arrayBuffer());
        }
        const sampleRate = 44100;
        const offCtx = new OfflineAudioContext(2, Math.ceil(duration * sampleRate), sampleRate);
        const master = offCtx.createGain();
        master.connect(offCtx.destination);
        const stepSec = stepSeconds(this);

        for (const track of this.audibleTracks()) {
            const gainNode = offCtx.createGain();
            gainNode.gain.value = Math.pow(10, track.gain / 20);
            const panNode = offCtx.createStereoPanner();
            panNode.pan.value = track.pan;
            panNode.connect(gainNode);
            gainNode.connect(master);

            for (const clip of track.clips) {
                // 再生と同じ範囲・同じフェードで鳴らす
                const part = clipPortion(clip, 0);
                if (!part) continue;
                const src = offCtx.createBufferSource();
                src.buffer = clip.buffer;
                this._connectClipSource(offCtx, src, clip, part.into, part.length, part.at, panNode);
                src.start(part.at, part.bufferOffset, part.length);
            }

            for (const n of this.soundingNotes(track)) {
                const freq = NOTE_FREQ[`${n.note}${n.octave}`];
                if (!freq) continue;
                const noteStart = this.gridOffset + n.step * stepSec;
                const noteDur = n.length * stepSec;
                // ドラムのトラックのノートは、再生と同じ音で書き出す
                const voice = this.drumVoiceOf(track, n);
                if (voice) {
                    playDrum(offCtx, panNode, voice, noteStart, noteLevel(n.velocity));
                    continue;
                }
                const attack = 0.01;
                const release = Math.min(0.15, noteDur * 0.3);
                const sustainDur = Math.max(0, noteDur - attack - release);
                const osc = offCtx.createOscillator();
                const g = offCtx.createGain();
                osc.type = 'triangle';
                osc.frequency.value = freq;
                const level = noteLevel(n.velocity);
                g.gain.setValueAtTime(0, noteStart);
                g.gain.linearRampToValueAtTime(level, noteStart + attack);
                g.gain.setValueAtTime(level, noteStart + attack + sustainDur);
                g.gain.linearRampToValueAtTime(0, noteStart + noteDur);
                osc.connect(g);
                g.connect(panNode);
                osc.start(noteStart);
                osc.stop(noteStart + noteDur + 0.01);
            }
        }

        return await offCtx.startRendering();
    }

    /**
     * 全トラックをミックスダウンして WAV Blob を返す。
     * @returns WAV 形式の Blob。コンテンツが空の場合は null
     */
    async exportWav(): Promise<Blob | null> {
        if (isDesktop()) {
            if (this.getTotalDuration() === 0) return null;
            return await nativeAudio.render(this._exportRequest());
        }
        const buffer = await this.mixdown();
        if (!buffer) return null;
        return this._audioBufferToWav(buffer);
    }

    /**
     * AudioBuffer を PCM 16bit WAV フォーマットの Blob に変換する。
     * @param buffer - 変換元の AudioBuffer
     * @returns audio/wav の Blob
     */
    _audioBufferToWav(buffer: AudioBuffer): Blob {
        const numChannels = buffer.numberOfChannels;
        const sampleRate = buffer.sampleRate;
        const length = buffer.length;
        const bytesPerSample = 2;
        const dataLength = length * numChannels * bytesPerSample;
        const headerLength = 44;
        const wav = new ArrayBuffer(headerLength + dataLength);
        const view = new DataView(wav);
        const writeString = (offset: number, str: string): void => {
            for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
        };
        writeString(0, 'RIFF');
        view.setUint32(4, 36 + dataLength, true);
        writeString(8, 'WAVE');
        writeString(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, numChannels, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * numChannels * bytesPerSample, true);
        view.setUint16(32, numChannels * bytesPerSample, true);
        view.setUint16(34, 8 * bytesPerSample, true);
        writeString(36, 'data');
        view.setUint32(40, dataLength, true);
        const channels: Float32Array[] = [];
        for (let ch = 0; ch < numChannels; ch++) channels.push(buffer.getChannelData(ch));
        let offset = 44;
        for (let i = 0; i < length; i++) {
            for (let ch = 0; ch < numChannels; ch++) {
                const sample = Math.max(-1, Math.min(1, channels[ch][i]));
                view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7FFF, true);
                offset += 2;
            }
        }
        return new Blob([wav], { type: 'audio/wav' });
    }
}

// シングルトンインスタンス
const engine = new AudioEngine();
export default engine;
export type { AudioEngine };
export { NOTE_FREQ };
