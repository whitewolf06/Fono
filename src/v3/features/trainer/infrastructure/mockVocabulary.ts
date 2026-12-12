import type { Dictation } from "../../../shared/domain/contracts";
import { transcriptWords } from "../domain/analysis";
import type { Vocabulary } from "../domain/report";

// Match the desktop rules for the in-memory browser examples.
const common = new Set(
  "это как что вот для или при его она они ему нас тут там тот все еще уже мне тебе меня тебя вам нам этот этого эти этом эту так есть был быть была было будет если чтобы когда где чем кто который которая которые потом the that and this for you with are from".split(
    " ",
  ),
);
const phrases = new Set([
  "в общем",
  "как бы",
  "по сути",
  "то есть",
  "на самом",
  "в принципе",
]);
const useful = (word: string) =>
  word.length >= 3 && word.length <= 40 && !common.has(word);
function stats(entries: Dictation[]) {
  const counts = new Map<
    string,
    { count: number; sessions: Set<string>; sessionId: string }
  >();
  const group = new Set<string>();
  let total = 0,
    distinct = 0;
  for (const entry of entries) {
    const words = transcriptWords(
      (entry.original ?? "").toLowerCase().replaceAll("ё", "е"),
    );
    const add = (key: string) => {
      const term = counts.get(key) ?? {
        count: 0,
        sessions: new Set<string>(),
        sessionId: entry.id,
      };
      term.count++;
      term.sessions.add(entry.id);
      term.sessionId = entry.id;
      counts.set(key, term);
    };
    words.forEach((word, i) => {
      total++;
      group.add(word);
      if (total % 50 === 0) {
        distinct += group.size;
        group.clear();
      }
      if (useful(word)) add(word);
      const next = words[i + 1];
      if (
        next &&
        ((useful(word) && useful(next)) || phrases.has(word + " " + next))
      )
        add(word + " " + next);
    });
  }
  return {
    counts,
    total,
    unique: total >= 50 ? distinct / Math.floor(total / 50) : null,
  };
}

export function mockVocabulary(
  entries: Dictation[],
  previous: Dictation[],
): Vocabulary {
  const now = stats(entries),
    before = stats(previous);
  return {
    previousSessions: previous.length,
    previousWords: before.total,
    uniquePer50: now.unique,
    previousUniquePer50: before.unique,
    terms: Array.from(now.counts)
      .filter(([, term]) => term.count >= 2)
      .map(([label, term]) => ({
        label,
        sessionId: term.sessionId,
        count: term.count,
        sessions: term.sessions.size,
        perThousand: (term.count * 1000) / now.total,
        previousPerThousand:
          before.total >= 50
            ? ((before.counts.get(label)?.count ?? 0) * 1000) / before.total
            : null,
      }))
      .sort(
        (a, b) =>
          b.sessions - a.sessions ||
          b.count - a.count ||
          a.label.localeCompare(b.label),
      )
      .slice(0, 20),
  };
}
