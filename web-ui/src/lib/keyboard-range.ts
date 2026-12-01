/**
 * bunri DAW — 「弾く」画面の鍵盤の範囲を、つないでいる MIDI 鍵盤に合わせる。
 *
 * MIDI には「鍵盤が何個あるか」を伝える決まりが無く、鍵盤も送ってこない。分かるのは、機器の名前と、弾いた音の高さだけ。
 * そこで、次のように合わせる。
 *
 * - 機器の名前に、よくある鍵盤の数（25・32・37・49・61・76・88）が入っていれば、それを使う（`SMK25` → 25 鍵）
 * - 分からなければ 61 鍵。利用者が選んだ数があれば、それを使う
 * - 弾いた音が範囲の外なら、範囲をオクターブ単位でずらして、その音が入るようにする（鍵盤のオクターブの
 *   ボタンを押したときに追いつく）
 */

/** 選べる鍵盤の数。 */
export const KEY_COUNTS = [25, 32, 37, 49, 61, 76, 88] as const;
export type KeyCount = typeof KEY_COUNTS[number];

/** 名前で分からないときの鍵盤の数。 */
export const DEFAULT_KEY_COUNT: KeyCount = 61;

/** 鍵盤の数ごとの、いちばん低い鍵（オクターブのボタンを押していないとき。多くの機種の並び）。 */
const LOWEST_OF: Readonly<Record<KeyCount, number>> = {
    25: 48, // C3〜C5
    32: 41, // F2〜C5
    37: 48, // C3〜C6
    49: 36, // C2〜C6
    61: 36, // C2〜C7
    76: 28, // E1〜G7
    88: 21, // A0〜C8
};

/** 知っている鍵盤の数か。 */
export function isKeyCount(value: unknown): value is KeyCount {
    return KEY_COUNTS.includes(value as KeyCount);
}

/**
 * 機器の名前から、鍵盤の数を推し量る。名前に数が入っていなければ null。
 * 数字の続きの一部（`2025` の `25` など）は拾わない。
 * @param names - つないでいる機器の名前（複数つないでいれば、いちばん多いもの）
 */
export function guessKeyCount(names: readonly string[]): KeyCount | null {
    let found: KeyCount | null = null;
    for (const name of names) {
        for (const match of name.matchAll(/(?<!\d)(\d{2})(?!\d)/g)) {
            const count = Number(match[1]);
            if (isKeyCount(count) && (found === null || count > found)) found = count;
        }
    }
    return found;
}

/** 鍵盤の範囲（両端を含む MIDI ノート番号）。 */
export interface KeyRange {
    lowest: number;
    highest: number;
}

/** 鍵盤の数から、オクターブのボタンを押していないときの範囲。 */
export function rangeOf(count: KeyCount): KeyRange {
    const lowest = LOWEST_OF[count];
    return { lowest, highest: lowest + count - 1 };
}

/**
 * 弾いた音 `pitch` が範囲に入るよう、範囲をオクターブ単位でずらす（入っていれば、そのまま返す）。
 * MIDI ノート番号の範囲（0〜127）からは、はみ出さない。
 */
export function followPitch(range: KeyRange, pitch: number): KeyRange {
    if (!Number.isFinite(pitch) || (pitch >= range.lowest && pitch <= range.highest)) return range;
    const width = range.highest - range.lowest;
    let lowest = range.lowest;
    while (pitch < lowest && lowest - 12 >= 0) lowest -= 12;
    while (pitch > lowest + width && lowest + width + 12 <= 127) lowest += 12;
    return lowest === range.lowest ? range : { lowest, highest: lowest + width };
}
