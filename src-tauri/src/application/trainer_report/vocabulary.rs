//! Descriptive frequencies, not a language proficiency score. Exact word
//! forms are compared in equal windows irrespective of recording length.
use crate::types::DictationHistoryEntry;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

const WINDOW: usize = 50;
const STOP: &[&str] = &[
    "это",
    "как",
    "что",
    "вот",
    "для",
    "или",
    "при",
    "его",
    "она",
    "они",
    "ему",
    "нас",
    "тут",
    "там",
    "тот",
    "все",
    "еще",
    "уже",
    "мне",
    "тебе",
    "меня",
    "тебя",
    "вам",
    "нам",
    "этот",
    "этого",
    "эти",
    "этом",
    "эту",
    "так",
    "есть",
    "был",
    "быть",
    "была",
    "было",
    "будет",
    "если",
    "чтобы",
    "когда",
    "где",
    "чем",
    "кто",
    "который",
    "которая",
    "которые",
    "потом",
    "the",
    "that",
    "and",
    "this",
    "for",
    "you",
    "with",
    "are",
    "from",
];

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vocabulary {
    pub previous_sessions: usize,
    pub previous_words: usize,
    pub unique_per_50: Option<f64>,
    pub previous_unique_per_50: Option<f64>,
    pub terms: Vec<Term>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Term {
    pub label: String,
    pub count: usize,
    pub sessions: usize,
    pub per_thousand: f64,
    pub previous_per_thousand: Option<f64>,
    pub session_id: String,
}

#[derive(Default)]
struct Stats {
    words: usize,
    variation: Option<f64>,
    counts: HashMap<String, (usize, usize, usize)>,
}

fn stats(entries: &[DictationHistoryEntry]) -> Stats {
    let mut out = Stats::default();
    let mut window = HashSet::new();
    let mut distinct = 0;
    for (index, entry) in entries.iter().enumerate() {
        let words =
            crate::speech_metrics::normalized_words(entry.original_text.as_deref().unwrap_or(""));
        for (i, word) in words.iter().enumerate() {
            out.words += 1;
            window.insert(word.clone());
            if out.words % WINDOW == 0 {
                distinct += window.len();
                window.clear();
            }
            let mut record = |key: String| {
                let data = out.counts.entry(key).or_insert((0, 0, usize::MAX));
                data.0 += 1;
                if data.2 != index {
                    data.1 += 1;
                    data.2 = index;
                }
            };
            let useful = |w: &str| (3..=40).contains(&w.chars().count()) && !STOP.contains(&w);
            if useful(word) {
                record(word.clone());
            }
            if let Some(next) = words.get(i + 1) {
                if (useful(word) && useful(next))
                    || matches!(
                        (word.as_str(), next.as_str()),
                        ("в", "общем")
                            | ("как", "бы")
                            | ("по", "сути")
                            | ("то", "есть")
                            | ("на", "самом")
                            | ("в", "принципе")
                    )
                {
                    record(format!("{word} {next}"));
                }
            }
        }
    }
    let samples = out.words / WINDOW;
    out.variation = (samples > 0).then(|| distinct as f64 / samples as f64);
    out
}

pub(crate) fn analyze(
    entries: &[DictationHistoryEntry],
    previous: &[DictationHistoryEntry],
) -> Vocabulary {
    let now = stats(entries);
    let before = stats(previous);
    let rate = |count: usize, words: usize| count as f64 * 1000.0 / words as f64;
    let mut terms: Vec<_> = now
        .counts
        .into_iter()
        .filter(|(_, (count, _, _))| *count >= 2)
        .map(|(label, (count, sessions, index))| Term {
            previous_per_thousand: (before.words >= WINDOW)
                .then(|| rate(before.counts.get(&label).map_or(0, |v| v.0), before.words)),
            label,
            count,
            sessions,
            per_thousand: rate(count, now.words),
            session_id: entries[index].id.clone(),
        })
        .collect();
    terms.sort_by(|a, b| {
        b.sessions
            .cmp(&a.sessions)
            .then(b.count.cmp(&a.count))
            .then(a.label.cmp(&b.label))
    });
    terms.truncate(20);
    Vocabulary {
        previous_sessions: previous.len(),
        previous_words: before.words,
        unique_per_50: now.variation,
        previous_unique_per_50: before.variation,
        terms,
    }
}
