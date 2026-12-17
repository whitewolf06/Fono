//! Append-only, bounded recovery journal. A crash leaves complete chunks only.
//! The renderer can refer to a row by id, never by a path or a SQL expression.
use super::protection::transform;
use crate::pipeline::MAX_RECORDING_SECONDS;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;

pub(super) const RATE: usize = 16_000;
const MAX_SAMPLES: usize = RATE * MAX_RECORDING_SECONDS;
const CHUNK: usize = RATE * 4;
const MAX_ROWS: i64 = 32;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug)]
pub(super) struct Unavailable;
impl From<rusqlite::Error> for Unavailable {
    fn from(_: rusqlite::Error) -> Self {
        Self
    }
}
pub(super) type Result<T> = std::result::Result<T, Unavailable>;
pub(super) fn unavailable() -> Unavailable {
    Unavailable
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Entry {
    pub id: String,
    pub started_ms: i64,
    pub duration_ms: usize,
    pub reason: String,
}

pub(super) struct Store(Connection);
impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(std::time::Duration::from_millis(400))?;
        db.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA secure_delete = ON;
             PRAGMA synchronous = FULL;
             CREATE TABLE IF NOT EXISTS recordings(
               id TEXT PRIMARY KEY, started INTEGER NOT NULL,
               reason TEXT NOT NULL, samples INTEGER NOT NULL, history_id TEXT
             );
             CREATE TABLE IF NOT EXISTS chunks(
               id TEXT REFERENCES recordings(id) ON DELETE CASCADE,
               pos INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(id, pos)
             );",
        )?;
        Ok(Self(db))
    }

    pub fn prune(&self, now: i64, days: u16, active: Option<&str>) -> Result<()> {
        let cutoff = now.saturating_sub(i64::from(days.min(7)) * DAY_MS);
        self.0
            .execute("DELETE FROM recordings WHERE started <= ?1", [cutoff])?;
        // A temporary recording must not evict a previous failure before
        // the outcome is known. Include abandoned rows from earlier runs.
        self.0.execute(
            "DELETE FROM recordings WHERE id IN (
                SELECT id FROM recordings
                WHERE id IS NOT ?1 OR reason NOT IN ('recording','processing')
                ORDER BY started DESC, rowid DESC LIMIT -1 OFFSET ?2)",
            params![active, MAX_ROWS],
        )?;
        Ok(())
    }

    pub fn count(&self, id: &str) -> Result<usize> {
        let n = self
            .0
            .query_row("SELECT samples FROM recordings WHERE id=?1", [id], |row| {
                row.get::<_, u32>(0)
            })
            .optional()?;
        Ok(n.unwrap_or_default() as usize)
    }

    // Offsets come from the same immutable prefix of the recording buffer.
    // Late timers cannot append to a sealed row or create a hole in its PCM.
    pub fn append(
        &mut self,
        id: &str,
        started: i64,
        at: usize,
        pcm: &[i16],
        seal: Option<&str>,
    ) -> Result<()> {
        let end = at
            .checked_add(pcm.len())
            .filter(|n| *n <= MAX_SAMPLES)
            .ok_or(Unavailable)?;
        if end == 0 {
            return Ok(());
        }
        let tx = self.0.transaction()?;
        tx.execute(
            "INSERT OR IGNORE INTO recordings(id, started, reason, samples)
                    VALUES(?1, ?2, 'recording', 0)",
            params![id, started],
        )?;
        let changed = tx.execute(
            "UPDATE recordings SET samples=?2, reason=?3
             WHERE id=?1 AND samples=?4 AND reason='recording'",
            params![id, end as i64, seal.unwrap_or("recording"), at as i64],
        )?;
        if changed != 1 {
            return Err(Unavailable);
        }
        for (i, chunk) in pcm.chunks(CHUNK).enumerate() {
            let bytes: Vec<u8> = chunk.iter().flat_map(|s| s.to_le_bytes()).collect();
            let protected = transform(&bytes, true)?;
            tx.execute(
                "INSERT INTO chunks(id,pos,data) VALUES(?1,?2,?3)",
                params![id, (at + i * CHUNK) as i64, protected],
            )?;
        }
        // Do not evict a previous failure for every short successful dictation.
        tx.execute(
            "DELETE FROM recordings WHERE id IN (
                      SELECT id FROM recordings WHERE reason NOT IN ('recording','processing')
                      ORDER BY started DESC, rowid DESC LIMIT -1 OFFSET ?1)",
            [MAX_ROWS],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn list(&self, active: Option<&str>) -> Result<Vec<Entry>> {
        let mut stmt = self.0.prepare(
            "SELECT id,started,samples,reason FROM recordings
             WHERE samples>0 AND (id IS NOT ?1 OR reason NOT IN ('recording','processing'))
             ORDER BY started DESC,rowid DESC LIMIT ?2",
        )?;
        let rows = stmt.query_map(params![active, MAX_ROWS], |row| {
            let samples = row.get::<_, u32>(2)? as usize;
            Ok(Entry {
                id: row.get(0)?,
                started_ms: row.get(1)?,
                duration_ms: samples.min(MAX_SAMPLES) * 1000 / RATE,
                reason: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn load(&self, id: &str) -> Result<Vec<i16>> {
        let size = self.count(id)?;
        if size == 0 || size > MAX_SAMPLES {
            return Err(Unavailable);
        }
        let mut pcm = Vec::with_capacity(size);
        let mut stmt = self.0.prepare(
            "SELECT pos, CASE WHEN length(data) <= ?2 THEN data END
             FROM chunks WHERE id=?1 ORDER BY pos",
        )?;
        let mut rows = stmt.query(params![id, (CHUNK * 2 + 4096) as i64])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, u32>(0)? as usize != pcm.len() {
                return Err(Unavailable);
            }
            let bytes = transform(&row.get::<_, Vec<u8>>(1)?, false)?;
            if bytes.is_empty() || bytes.len() % 2 != 0 || pcm.len() + bytes.len() / 2 > size {
                return Err(Unavailable);
            }
            pcm.extend(
                bytes
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]])),
            );
        }
        if pcm.len() != size {
            return Err(Unavailable);
        }
        Ok(pcm)
    }

    pub fn link(&self, id: &str, history: Option<&str>) -> Result<()> {
        self.0.execute(
            "UPDATE recordings SET history_id=?2 WHERE id=?1",
            params![id, history],
        )?;
        Ok(())
    }

    pub fn mark(&self, id: &str, reason: &str, history: Option<&str>) -> Result<()> {
        self.0.execute(
            "UPDATE recordings SET reason=CASE WHEN reason='gap' THEN reason ELSE ?2 END,
             history_id=COALESCE(?3,history_id) WHERE id=?1",
            params![id, reason, history],
        )?;
        Ok(())
    }

    pub fn discard_clean(&self, id: &str) -> Result<()> {
        self.0.execute(
            "DELETE FROM recordings WHERE id=?1 AND reason IN ('recording','processing')",
            [id],
        )?;
        Ok(())
    }
    pub fn delete(&self, id: &str) -> Result<()> {
        self.0.execute("DELETE FROM recordings WHERE id=?1", [id])?;
        Ok(())
    }
    pub fn clear_history(&self, id: Option<&str>) -> Result<()> {
        self.0.execute(
            "DELETE FROM recordings WHERE ?1 IS NULL OR history_id=?1",
            [id],
        )?;
        Ok(())
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    fn db() -> Store {
        Store::open(Path::new(":memory:")).unwrap()
    }
    fn chunk() -> Vec<i16> {
        (0..(RATE + 11))
            .map(|i| ((i * 79) % 65536) as i16)
            .collect()
    }

    #[test]
    fn checkpoint_survives_reopen_and_seal_does_not_repeat_the_prefix() {
        let path =
            std::env::temp_dir().join(format!("fono-audio-test-{}.sqlite3", uuid::Uuid::new_v4()));
        let a = chunk();
        let mut db = Store::open(&path).unwrap();
        db.append("op", 100, 0, &a, None).unwrap();
        assert!(db.list(Some("op")).unwrap().is_empty());
        drop(db);
        let mut db = Store::open(&path).unwrap();
        assert_eq!(db.list(None).unwrap().len(), 1);
        assert_eq!(db.load("op").unwrap(), a);
        assert!(db.append("op", 100, 0, &a, None).is_err());
        let tail = vec![i16::MIN; CHUNK + 1];
        db.append("op", 100, a.len(), &tail, Some("processing"))
            .unwrap();
        assert!(db
            .append("op", 100, a.len() + tail.len(), &a, None)
            .is_err());
        let full = [a, tail].concat();
        assert_eq!(db.load("op").unwrap(), full);
        db.mark("op", "server", None).unwrap();
        db.discard_clean("op").unwrap();
        assert_eq!(db.load("op").unwrap(), full);
        drop(db);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn clean_and_cancel_are_removed_but_failed_insertion_and_gap_survive_until_deletion() {
        let mut s = db();
        for (id, reason) in [
            ("ok", "processing"),
            ("cancel", "recording"),
            ("gap", "gap"),
            ("failed", "processing"),
        ] {
            s.append(id, 11, 0, &chunk(), Some(reason)).unwrap();
            if id == "failed" || id == "gap" {
                s.link(id, Some(id)).unwrap();
                s.mark(id, "insertion", None).unwrap();
            }
            s.discard_clean(id).unwrap();
        }
        let rows = s.list(None).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].reason, "insertion");
        assert_eq!(rows[1].reason, "gap");
        s.clear_history(Some("gap")).unwrap();
        assert!(s.load("gap").is_err());
        assert_eq!(s.load("failed").unwrap(), chunk());
        s.clear_history(None).unwrap();
        assert_eq!(
            s.0.query_row("SELECT count(*) FROM chunks", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn corrupted_or_missing_chunk_is_never_sent_as_complete_audio() {
        let mut s = db();
        let samples = chunk();
        s.append("op", 1, 0, &samples, None).unwrap();
        let bytes =
            s.0.query_row("SELECT data FROM chunks", [], |r| r.get::<_, Vec<u8>>(0))
                .unwrap();
        assert_ne!(
            bytes,
            samples
                .iter()
                .flat_map(|s| s.to_le_bytes())
                .collect::<Vec<_>>()
        );
        s.0.execute("UPDATE chunks SET data=zeroblob(64)", [])
            .unwrap();
        assert!(s.load("op").is_err());
        s.0.execute("DELETE FROM chunks", []).unwrap();
        assert!(s.load("op").is_err());
        assert!(s.load("../invalid").is_err());
        assert!(s.append("new", 1, MAX_SAMPLES, &[1], None).is_err());
    }

    #[test]
    fn limit_and_ttl_are_enforced_by_age_including_crash_recovery() {
        let mut s = db();
        for i in 0..MAX_ROWS + 2 {
            s.append(&format!("test-{i}"), i, 0, &[43], Some("gap"))
                .unwrap();
        }
        s.append("live", 100, 0, &[31], None).unwrap();
        s.prune(150, 7, Some("live")).unwrap();
        s.discard_clean("live").unwrap();
        assert!(s.load("test-0").is_err());
        assert_eq!(s.list(None).unwrap().len(), MAX_ROWS as usize);
        s.prune(DAY_MS * 7 + 1, 365, None).unwrap();
        assert_eq!(s.list(None).unwrap().len(), MAX_ROWS as usize);
        s.prune(DAY_MS * 7 + MAX_ROWS + 2, 365, None).unwrap();
        assert!(s.list(None).unwrap().is_empty());
        s.append("test", 0, 0, &[31], None).unwrap();
        s.prune(DAY_MS, 1, None).unwrap();
        assert!(s.load("test").is_err());
    }

    #[test]
    #[ignore = "requires the local pinned Whisper Tiny model from the STT quality suite"]
    fn russian_public_wav_to_checkpoints_to_offline_whisper() {
        use crate::{
            pipeline::Pipeline,
            stt::WorkerPaths,
            types::{AccelerationMode, Settings, SttModelSelection},
        };
        use fono_core::OperationCancellation;
        use sha2::{Digest, Sha256};
        let root = Path::new(env!("CARGO_MANIFEST_DIR"));
        let model_file = root.join("../build/stt-quality/ggml-tiny.bin");
        assert_eq!(
            format!("{:x}", Sha256::digest(std::fs::read(&model_file).unwrap())),
            "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21"
        );
        let model = SttModelSelection::from_whisper_path(model_file.to_string_lossy().into_owned());
        let pipeline = Pipeline::new();
        let workers = WorkerPaths::from_resource_dir(root)
            .with_speech_vad(root.join("resources/vad/silero_vad.onnx"));
        let cancel = OperationCancellation::default();
        pipeline
            .stt()
            .ensure_model_loaded(&model, AccelerationMode::Cpu, &workers, &cancel)
            .unwrap();
        let fixture = root.join("tests/fixtures/stt-quality/ru-01.wav");
        let samples = crate::application::audio_ingest::decode_file(&fixture, Default::default())
            .unwrap()
            .pcm_samples;
        let mut db = db();
        for (i, chunk) in samples.chunks(RATE).enumerate() {
            db.append("public", 1, i * RATE, chunk, None).unwrap();
        }
        db.append("public", 1, samples.len(), &[], Some("server"))
            .unwrap();
        let restored = db.load("public").unwrap();
        assert_eq!(restored, samples);
        let _permit = pipeline.scheduler().acquire(true, &cancel).unwrap();
        let result = pipeline
            .stt()
            .transcribe_cancellable_with_options(
                &restored,
                "ru",
                cancel,
                Settings::default().decoding_options(),
            )
            .unwrap();
        assert_eq!(pipeline.stt().device(), "CPU");
        assert!(
            result
                .text
                .chars()
                .filter(|c| ('А'..='я').contains(c))
                .count()
                > 5
        );
        println!(
            "restored {} samples, recognized {} characters on CPU",
            restored.len(),
            result.text.chars().count()
        );
    }
}
