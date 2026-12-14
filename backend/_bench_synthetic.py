"""正解つきの試験曲を作る（ゲーム曲向けのパート分離の物差し）。

和の撥弦（琴の代わり）・ピアノ・弦・低音（と管）を楽器の素材（SFZ）で別々に鳴らし、
同じ形の残響をかけてから混ぜる。楽器ごとの残響込みの音を正解として残すので、
分離の結果のどこに、どの楽器が、どれだけ入ったかを数で比べられる（``separation_bench.py``）。

ノートの組み立てと残響のインパルス応答は、乱数の種を固定して毎回同じに作る。
音を鳴らすのは Rust の engine（sfizz）の例 ``render_parts``。アプリの再生と同じ素材・同じ鳴らし方になる。

足し合わせて作った曲なので、生成 AI の曲（楽器ごとの音を足して作られていない）での分かれ方までは測れない。
素材の音色にも寄る。順位や差の目安として使い、聴き比べと組にする（docs/benchmarks/separation-method.md）。
"""
import argparse
import hashlib
import json
from pathlib import Path
import random
import shutil
import subprocess
import tempfile

TICKS = 960
SAMPLE_RATE = 48000
SECONDS = 30.0
# 曲の終わりの余韻のぶん、最後のノートをここより前に収める（秒）
TAIL_SECONDS = 2.0
# 全部を混ぜた音のピーク（dBFS）
MIX_PEAK_DBFS = -1.0
FORMAT_VERSION = 1

# 和音の進行（1 小節に 1 つ）。ルートの音名の高さ（0 = C）と、和音の音の高さの集まり
PROGRESSIONS = {
    "d-minor": [(2, (2, 5, 9)), (10, (10, 2, 5)), (7, (7, 10, 2)), (9, (9, 1, 4))],
    "a-minor": [(9, (9, 0, 4)), (5, (5, 9, 0)), (0, (0, 4, 7)), (7, (7, 11, 2))],
}

# 楽器の組。各パートは (素材の包み, 包みの中の SFZ, 鳴らす音域)。同じパートの SFZ は足して 1 つの正解にする。
# 音域は素材の鳴る範囲の内側に取る（範囲の外のノートは鳴らない）。
SOUND_SETS = {
    # 和の撥弦は VCSL のダン・チャイン（ベトナムの箏。琴と同じ仲間の撥弦の楽器）
    "wa": {
        "bpm": 84, "progression": "d-minor", "scale": (2, 4, 5, 9, 10), "seed": 1,
        "parts": {
            "pluck": [("vcsl", "Chordophones/Zithers/Dan Tranh - Normal.sfz", (50, 84))],
            "piano": [("salamander", "Salamander Grand Piano V3.sfz", (36, 96))],
            "strings": [("vsco2", "ViolinEnsSusVib.sfz", (55, 84)), ("vsco2", "CelloEnsSusVib.sfz", (38, 62))],
            "bass": [("vsco2", "ContrabassPizz.sfz", (28, 50))],
        },
    },
    # 撥弦をハープにし、管（フルート）を足した組
    "harp": {
        "bpm": 96, "progression": "a-minor", "scale": (9, 11, 0, 4, 5), "seed": 2,
        "parts": {
            "pluck": [("vsco2", "Harp.sfz", (48, 91))],
            "piano": [("vcsl", "Chordophones/Zithers/Grand Piano, Kawai.sfz", (36, 96))],
            "strings": [("vsco2", "ViolaEnsSusVib.sfz", (53, 79)), ("vsco2", "CelloEnsSusVib.sfz", (38, 62))],
            "wind": [("vsco2", "FluteSusNV.sfz", (72, 93))],
            "bass": [("vsco2", "ContrabassSusNV.sfz", (28, 50))],
        },
    },
}

# 残響の長さ（秒。0 は残響なし）と、元の音に対する残響の大きさ（dB）
REVERBS = {"dry": (0.0, None), "hall15": (1.5, -5.0), "hall30": (3.0, -3.0)}
# パートごとの、残響の前の大きさ（RMS の dBFS）。低音は残響を控えめにする（dB）
LEVELS_DBFS = {"pluck": -20.0, "piano": -21.0, "strings": -23.0, "wind": -23.0, "bass": -21.0}
SEND_OFFSET_DB = {"bass": -6.0}


def file_hash(path):
    """出来た音声の同一性を残す。中身はログへ出さない。"""
    digest = hashlib.sha256()
    with Path(path).open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def pitches_of(classes, low, high):
    """音域の中で、音名の高さの集まりに入る MIDI の高さを低い順に返す。"""
    return [pitch for pitch in range(low, high + 1) if pitch % 12 in classes]


def nearest(candidates, target):
    """声部が跳ばないよう、前の高さにいちばん近い候補を返す。"""
    return min(candidates, key=lambda pitch: (abs(pitch - target), pitch))


def compose(sound_set, seconds=SECONDS):
    """楽器の組から、パートごと・SFZ ごとのノートを決まった種で組み立てる。

    Returns:
        dict: ``{パート: [[[開始, 長さ, 高さ, 強さ], ...], ...]}``。内側のリストは、パートの SFZ と同じ並び。
    """
    rng = random.Random(sound_set["seed"])
    bpm = sound_set["bpm"]
    bar = 4 * TICKS
    bars = int((seconds - TAIL_SECONDS) // (4 * 60 / bpm))
    progression = PROGRESSIONS[sound_set["progression"]]
    scale = set(sound_set["scale"])
    parts = sound_set["parts"]
    notes = {name: [[] for _ in sfzs] for name, sfzs in parts.items()}
    eighth, quarter = TICKS // 2, TICKS

    for index in range(bars):
        start = index * bar
        root, chord = progression[index % len(progression)]
        chord_scale = set(chord) | scale

        if "pluck" in parts:
            low, high = parts["pluck"][0][2]
            pool = pitches_of(chord_scale, low + 7, high)
            # 撥弦は 8 分の分散和音が中心。ときどき刻み（トレモロ風）や休みを入れ、ほかの楽器だけの所も作る
            kind = rng.choices(("arp", "tremolo", "rest"), weights=(6, 2, 1))[0]
            if kind == "arp":
                position = rng.randrange(len(pool) // 2)
                for step in range(8):
                    position = max(0, min(len(pool) - 1, position + rng.choice((-2, -1, 1, 1, 2))))
                    notes["pluck"][0].append([start + step * eighth, int(eighth * 1.8), pool[position], rng.randint(70, 110)])
            elif kind == "tremolo":
                pitch = rng.choice(pitches_of(chord, low + 12, high))
                for step in range(8):
                    notes["pluck"][0].append([start + step * eighth // 2, eighth // 2, pitch, rng.randint(60, 95)])
                for step in range(4, 8):
                    notes["pluck"][0].append([start + step * eighth, int(eighth * 1.8),
                                              rng.choice(pool), rng.randint(70, 105)])

        if "piano" in parts:
            low, high = parts["piano"][0][2]
            # 左手は 2 分の和音、右手は撥弦と音域が重なる旋律（分けにくい条件をわざと入れる）
            left = pitches_of(chord, max(low, 48), 64)[:3]
            for beat in (0, 2):
                for pitch in left:
                    notes["piano"][0].append([start + beat * quarter, 2 * quarter - 40, pitch, rng.randint(55, 80)])
            if rng.random() < 0.75:
                melody = pitches_of(chord_scale, 67, min(high, 86))
                position = rng.randrange(len(melody))
                beat = 0.0
                while beat < 4:
                    length = rng.choice((0.5, 1.0, 1.0, 1.5))
                    position = max(0, min(len(melody) - 1, position + rng.choice((-1, -1, 1, 2, -2))))
                    notes["piano"][0].append([start + int(beat * quarter), int(length * quarter) - 20,
                                              melody[position], rng.randint(65, 100)])
                    beat += length

        if "strings" in parts:
            for track, (_, _, (low, high)) in enumerate(parts["strings"]):
                voices = 2 if track == 0 else 1
                candidates = pitches_of(chord, low, high) or pitches_of(chord_scale, low, high)
                previous = (low + high) // 2
                for voice in range(voices):
                    pitch = nearest(candidates, previous + voice * 4)
                    candidates = [p for p in candidates if p != pitch] or candidates
                    # 弦は小節をまたいで少し重ねる（レガート）
                    notes["strings"][track].append([start, int(bar * 1.05), pitch, rng.randint(60, 85)])

        if "wind" in parts:
            low, high = parts["wind"][0][2]
            if rng.random() < 0.7:
                for half in (0, 2):
                    notes["wind"][0].append([start + half * quarter, 2 * quarter - 30,
                                             rng.choice(pitches_of(chord_scale, low, high)), rng.randint(60, 90)])

        if "bass" in parts:
            low, high = parts["bass"][0][2]
            roots = pitches_of({root}, low, high)
            fifths = pitches_of({(root + 7) % 12}, low, high)
            pitch = roots[len(roots) // 2]
            notes["bass"][0].append([start, int(1.5 * quarter), pitch, rng.randint(80, 105)])
            notes["bass"][0].append([start + 2 * quarter, quarter, nearest(fifths, pitch), rng.randint(70, 95)])
    return notes


def impulse_response(rate, rt60, seed):
    """減衰の速さを帯域ごとに変えた、左右で別の雑音のインパルス応答（エネルギーを 1 にそろえる）。

    低い帯域は長く、高い帯域は短く響く（実際の部屋に近い）。最初に 15 ms の間を置く。
    """
    import numpy as np
    from scipy.signal import butter, sosfilt

    rng = np.random.default_rng(seed)
    length = int(rate * rt60 * 1.3)
    t = np.arange(length) / rate
    bands = [(butter(4, 500, "lowpass", fs=rate, output="sos"), 1.15),
             (butter(4, (500, 4000), "bandpass", fs=rate, output="sos"), 1.0),
             (butter(4, 4000, "highpass", fs=rate, output="sos"), 0.55)]
    channels = []
    for _ in range(2):
        noise = rng.standard_normal(length)
        channel = sum(sosfilt(sos, noise) * 10 ** (-3 * t / (rt60 * factor)) for sos, factor in bands)
        channels.append(np.concatenate([np.zeros(int(0.015 * rate)), channel]))
    response = np.stack(channels, axis=1)
    return response / np.sqrt(np.sum(response ** 2) / 2)


def add_reverb(dry, response, level_db):
    """元の音に、指定した大きさの残響を足す。長さは元の音にそろえる（残響の尾は切る）。"""
    import numpy as np
    from scipy.signal import fftconvolve

    if response is None:
        return dry.copy()
    wet = np.stack([fftconvolve(dry[:, ch], response[:, ch])[:len(dry)] for ch in range(2)], axis=1)
    dry_energy, wet_energy = np.sum(dry ** 2), np.sum(wet ** 2)
    if wet_energy <= 0:
        return dry.copy()
    return dry + wet * np.sqrt(dry_energy / wet_energy * 10 ** (level_db / 10))


def find_sfz(instruments_dir, pack, relative, version):
    """データ置き場の素材の包みから SFZ を探す（置き場の決まりは ``instruments.pack_dir`` と同じ）。"""
    path = Path(instruments_dir) / pack / version / relative
    if not path.is_file():
        raise FileNotFoundError(f"楽器の素材が見つかりません（アプリで導入してください）: {pack} / {relative}")
    return path


def render_with_engine(renderer):
    """``render_parts`` の実行ファイルで、曲の JSON を楽器ごとの WAV にする関数を返す。"""
    def render(spec_path, out_dir):
        subprocess.run([str(renderer), str(spec_path), str(out_dir)], check=True, capture_output=True)
    return render


def build_cases(output_dir, instruments_dir, render, catalog, seconds=SECONDS):
    """楽器の組 × 残響の長さのケースを作り、正解・混ぜた音・来歴の manifest を書く。

    Args:
        output_dir: 新しく作る出力先。既に在れば上書きせず失敗する。
        instruments_dir: 楽器の素材の置き場（データ置き場の ``instruments/``）。
        render: ``render(曲の JSON, 出力のディレクトリ)``。トラックごとに ``<name>.wav`` を書く。
        catalog: 素材の包みの表（``instrument_catalog.json`` の ``packs``）。版で置き場を決め、ライセンスを来歴に残す。
        seconds: 1 ケースの長さ（秒）。

    Returns:
        dict: manifest の中身。
    """
    import numpy as np
    import soundfile as sf

    output_dir = Path(output_dir)
    if output_dir.exists() or output_dir.is_symlink():
        raise FileExistsError("出力先は既にあります。新しい場所を指定してください")
    frames = int(round(seconds * SAMPLE_RATE))
    manifest = {"version": FORMAT_VERSION, "sample_rate": SAMPLE_RATE, "seconds": seconds,
                "mix_peak_dbfs": MIX_PEAK_DBFS, "levels_dbfs": LEVELS_DBFS, "send_offset_db": SEND_OFFSET_DB,
                "note": "足し合わせた試験曲。正解は楽器ごとの残響込みの音。生成AIの曲での分かれ方の証明にはしない。",
                "cases": []}
    output_dir.mkdir(parents=True)
    try:
        for set_id, sound_set in SOUND_SETS.items():
            notes = compose(sound_set, seconds)
            tracks, sources = [], {}
            for part, sfzs in sound_set["parts"].items():
                for index, (pack, relative, _) in enumerate(sfzs):
                    path = find_sfz(instruments_dir, pack, relative, catalog[pack]["version"])
                    tracks.append({"name": f"{part}_{index}", "sfz": str(path.resolve()), "notes": notes[part][index]})
                    sources.setdefault(part, []).append({
                        "pack": pack, "version": catalog[pack]["version"], "sfz": relative,
                        "license": catalog[pack].get("license"),
                        "notes": len(notes[part][index])})
            spec = {"bpm": sound_set["bpm"], "sample_rate": SAMPLE_RATE, "frames": frames, "tracks": tracks}
            (output_dir / f"{set_id}-notes.json").write_text(json.dumps(spec, ensure_ascii=False) + "\n")
            dry = {}
            with tempfile.TemporaryDirectory(prefix="bunri-synthetic-") as temporary:
                render(output_dir / f"{set_id}-notes.json", Path(temporary))
                for track in tracks:
                    audio, rate = sf.read(Path(temporary) / f"{track['name']}.wav", dtype="float64", always_2d=True)
                    if rate != SAMPLE_RATE or audio.shape != (frames, 2):
                        raise ValueError(f"描画した音の形が想定と違います: {track['name']}")
                    if np.max(np.abs(audio)) < 1e-4:
                        raise ValueError(f"描画した音が無音です（音域や素材を確かめてください）: {track['name']}")
                    part = track["name"].rsplit("_", 1)[0]
                    dry[part] = dry.get(part, 0) + audio
            for part, audio in dry.items():
                rms = np.sqrt(np.mean(audio ** 2))
                dry[part] = audio * (10 ** (LEVELS_DBFS[part] / 20) / rms)

            for reverb_index, (reverb_id, (rt60, level_db)) in enumerate(REVERBS.items()):
                case_id = f"synth-{set_id}-{reverb_id}"
                case = output_dir / case_id
                (case / "references").mkdir(parents=True)
                response = None if rt60 == 0 else impulse_response(SAMPLE_RATE, rt60, seed=100 + reverb_index)
                wet = {part: add_reverb(audio, response, None if level_db is None else level_db + SEND_OFFSET_DB.get(part, 0.0))
                       for part, audio in dry.items()}
                peak = np.max(np.abs(sum(wet.values())))
                gain = 10 ** (MIX_PEAK_DBFS / 20) / peak
                references = {}
                stored = []
                for part, audio in wet.items():
                    values = (audio * gain).astype(np.float32)
                    path = case / "references" / f"{part}.wav"
                    sf.write(path, values, SAMPLE_RATE, subtype="FLOAT")
                    stored.append(values.astype(np.float64))
                    references[part] = {"sha256": file_hash(path),
                                        "rms_dbfs": float(10 * np.log10(np.mean(values.astype(np.float64) ** 2) + 1e-30))}
                # 混ぜた音は、保存した正解（float32）の和そのものにする
                mixture = np.sum(stored, axis=0).astype(np.float32)
                sf.write(case / "mixture.wav", mixture, SAMPLE_RATE, subtype="FLOAT")
                manifest["cases"].append({
                    "id": case_id, "sound_set": set_id, "bpm": sound_set["bpm"], "progression": sound_set["progression"],
                    "compose_seed": sound_set["seed"], "reverb": {"id": reverb_id, "rt60": rt60, "level_db": level_db,
                                                                  "seed": None if rt60 == 0 else 100 + reverb_index},
                    "instruments": list(dry), "sources": sources, "references": references,
                    "mixture_sha256": file_hash(case / "mixture.wav"),
                })
        (output_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
    except BaseException:
        shutil.rmtree(output_dir, ignore_errors=True)
        raise
    return manifest


def main():
    from audio_utils import data_dir

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--renderer", type=Path, required=True,
                        help="cargo build --release -p bunri-audio --example render_parts で出来る実行ファイル")
    parser.add_argument("--instruments-dir", type=Path, default=None)
    parser.add_argument("--seconds", type=float, default=SECONDS)
    args = parser.parse_args()
    catalog = json.loads((Path(__file__).with_name("instrument_catalog.json")).read_text())["packs"]
    build_cases(args.output_dir, args.instruments_dir or data_dir() / "instruments",
                render_with_engine(args.renderer), catalog, args.seconds)


if __name__ == "__main__":
    main()
