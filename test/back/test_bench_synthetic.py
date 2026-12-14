"""試験曲づくりが、同じ種で同じものを作り、正解の和を混ぜた音にすることを確かめる（実際の素材・engine は使わない）。"""
import json

import numpy as np
import pytest
import soundfile as sf

import _bench_synthetic as synthetic


def test_同じ種なら同じノートで_音域の外に出ない():
    for sound_set in synthetic.SOUND_SETS.values():
        first = synthetic.compose(sound_set)
        assert first == synthetic.compose(sound_set)
        for part, sfzs in sound_set["parts"].items():
            for index, (_, _, (low, high)) in enumerate(sfzs):
                notes = first[part][index]
                assert notes, f"{part} の {index} 番目にノートが無い"
                assert all(low <= pitch <= high and 1 <= velocity <= 127 and length > 0
                           for _, length, pitch, velocity in notes)
                # 最後のノートは余韻のぶんを残して終わる
                last_tick = max(start + length for start, length, _, _ in notes)
                assert last_tick * 60 / sound_set["bpm"] / synthetic.TICKS <= synthetic.SECONDS - 1.0


def test_インパルス応答は種で決まり_最初に間を置く():
    first = synthetic.impulse_response(16000, 0.5, seed=3)
    np.testing.assert_array_equal(first, synthetic.impulse_response(16000, 0.5, seed=3))
    assert first.shape[1] == 2
    assert np.sum(first ** 2) / 2 == pytest.approx(1.0)
    assert not np.any(first[:int(0.015 * 16000)])
    assert not np.allclose(first[:, 0], first[:, 1])


def test_残響は指定した大きさで足す():
    rng = np.random.default_rng(0)
    dry = rng.standard_normal((16000, 2)) * 0.1
    wet = synthetic.add_reverb(dry, synthetic.impulse_response(16000, 0.3, seed=1), -6.0)
    added = wet - dry
    assert 10 * np.log10(np.sum(added ** 2) / np.sum(dry ** 2)) == pytest.approx(-6.0, abs=0.01)
    np.testing.assert_array_equal(synthetic.add_reverb(dry, None, None), dry)


def fake_layout(tmp_path):
    """素材の置き場と包みの表を、本物の素材なしで作る。"""
    instruments = tmp_path / "instruments"
    catalog = {}
    for sound_set in synthetic.SOUND_SETS.values():
        for sfzs in sound_set["parts"].values():
            for pack, relative, _ in sfzs:
                catalog[pack] = {"version": "v1", "license": "CC0-1.0"}
                path = instruments / pack / "v1" / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("<region> sample=x.wav\n")
    return instruments, catalog


def sine_renderer(spec_path, out_dir):
    """トラックごとに別の高さの正弦波を書く、engine の代わり。"""
    spec = json.loads(spec_path.read_text())
    t = np.arange(spec["frames"]) / spec["sample_rate"]
    for index, track in enumerate(spec["tracks"]):
        tone = np.sin(2 * np.pi * (110 + 37 * index) * t) * 0.1
        sf.write(out_dir / f"{track['name']}.wav", np.column_stack([tone, tone * 0.5]), spec["sample_rate"], subtype="FLOAT")


def test_正解の和を混ぜた音にし_来歴を残す(tmp_path):
    instruments, catalog = fake_layout(tmp_path)
    manifest = synthetic.build_cases(tmp_path / "out", instruments, sine_renderer, catalog, seconds=3.0)
    assert len(manifest["cases"]) == len(synthetic.SOUND_SETS) * len(synthetic.REVERBS)
    for case in manifest["cases"]:
        folder = tmp_path / "out" / case["id"]
        mixture, rate = sf.read(folder / "mixture.wav", always_2d=True)
        references = [sf.read(folder / "references" / f"{name}.wav", always_2d=True)[0] for name in case["instruments"]]
        np.testing.assert_allclose(mixture, np.sum(references, axis=0), atol=1e-6)
        assert np.max(np.abs(mixture)) == pytest.approx(10 ** (synthetic.MIX_PEAK_DBFS / 20), rel=1e-5)
        assert case["references"]["pluck"]["sha256"] == synthetic.file_hash(folder / "references" / "pluck.wav")
        assert all(source["license"] == "CC0-1.0" for sources in case["sources"].values() for source in sources)
    assert json.loads((tmp_path / "out" / "manifest.json").read_text()) == manifest


def test_既存の出力先は上書きしない(tmp_path):
    instruments, catalog = fake_layout(tmp_path)
    (tmp_path / "out").mkdir()
    with pytest.raises(FileExistsError):
        synthetic.build_cases(tmp_path / "out", instruments, sine_renderer, catalog, seconds=3.0)


def test_無音の描画や素材の欠けは失敗にし_書きかけを残さない(tmp_path):
    instruments, catalog = fake_layout(tmp_path)

    def silent(spec_path, out_dir):
        spec = json.loads(spec_path.read_text())
        for track in spec["tracks"]:
            sf.write(out_dir / f"{track['name']}.wav", np.zeros((spec["frames"], 2)), spec["sample_rate"], subtype="FLOAT")

    with pytest.raises(ValueError, match="無音"):
        synthetic.build_cases(tmp_path / "out", instruments, silent, catalog, seconds=3.0)
    assert not (tmp_path / "out").exists()
    catalog["vsco2"]["version"] = "missing"
    with pytest.raises(FileNotFoundError, match="楽器の素材"):
        synthetic.build_cases(tmp_path / "out", instruments, sine_renderer, catalog, seconds=3.0)
    assert not (tmp_path / "out").exists()
