//! ノートの一覧 (JSON) から、楽器ごとの音を別々の WAV に書き出す (分離の試験曲を作る用)。
//!
//! ```sh
//! cargo run --release -p bunri-audio --example render_parts -- <曲.json> <出力のディレクトリ>
//! ```
//!
//! 曲の JSON:
//!
//! ```json
//! {"bpm": 84, "sample_rate": 48000, "frames": 1440000,
//!  "tracks": [{"name": "pluck", "sfz": "/abs/path.sfz", "notes": [[0, 480, 62, 96]]}]}
//! ```
//!
//! ノートは `[鳴り始めのティック, 長さのティック, 高さ, 強さ]`。1 拍は 960 ティック。
//! トラックは 1 本ずつ engine に渡して描画し、`<出力>/<name>.wav` (float32・ステレオ) に書く。
//! どのトラックも `frames` ちょうどの長さで切る (足し合わせた音が、そのまま試験曲になるように)。
//! 呼び出し側は `backend/_bench_synthetic.py`。アプリには入らない。
use bunri_audio::{Engine, EngineConfig, Instrument, Note, RenderOptions, Song, Track, WavFormat};
use serde_json::Value;
use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (Some(spec), Some(out)) = (args.get(1), args.get(2)) else {
        eprintln!("使い方: render_parts <曲.json> <出力のディレクトリ>");
        std::process::exit(2);
    };
    let fail = |e: &dyn std::fmt::Display| -> ! {
        eprintln!("{e}");
        std::process::exit(1);
    };
    let text = std::fs::read_to_string(spec).unwrap_or_else(|e| fail(&e));
    let spec: Value = serde_json::from_str(&text).unwrap_or_else(|e| fail(&e));
    let number = |key: &str| {
        spec[key]
            .as_f64()
            .unwrap_or_else(|| fail(&format!("{key} が数でない")))
    };
    let bpm = number("bpm");
    let sample_rate = number("sample_rate") as u32;
    let frames = number("frames") as u64;
    let tracks = spec["tracks"]
        .as_array()
        .unwrap_or_else(|| fail(&"tracks が配列でない"));
    let out = Path::new(out);
    std::fs::create_dir_all(out).unwrap_or_else(|e| fail(&e));

    for track in tracks {
        let name = track["name"]
            .as_str()
            .unwrap_or_else(|| fail(&"name が文字列でない"));
        // 出力の名前は、ディレクトリの外へ出ない単純な名前に限る
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            fail(&format!("使えないトラック名: {name}"));
        }
        let sfz = track["sfz"]
            .as_str()
            .unwrap_or_else(|| fail(&"sfz が文字列でない"));
        let notes = track["notes"]
            .as_array()
            .unwrap_or_else(|| fail(&"notes が配列でない"))
            .iter()
            .map(|n| {
                let v = |i: usize| {
                    n[i].as_u64()
                        .unwrap_or_else(|| fail(&"ノートは 4 つの整数"))
                };
                Note {
                    start: v(0),
                    length: v(1),
                    pitch: v(2) as u8,
                    velocity: v(3) as u8,
                }
            })
            .collect();
        let song = Song {
            bpm,
            tracks: vec![Track {
                instrument: Some(Instrument::Sampler { sfz: sfz.into() }),
                notes,
                ..Track::default()
            }],
            ..Song::default()
        };
        let config = EngineConfig {
            sample_rate,
            ..EngineConfig::default()
        };
        let mut engine = Engine::new(&song, &config).unwrap_or_else(|e| fail(&e));
        let options = RenderOptions {
            start: 0,
            end: Some(frames),
            ..RenderOptions::default()
        };
        let audio = bunri_audio::render(&mut engine, &options);
        let path = out.join(format!("{name}.wav"));
        audio
            .write_wav_file(&path, WavFormat::Float32)
            .unwrap_or_else(|e| fail(&e));
        println!("{name}: {} フレーム", audio.frames());
    }
}
