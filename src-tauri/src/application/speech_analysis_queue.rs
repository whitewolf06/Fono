//! Saving a dictation only enqueues local work. A stalled provider must never
//! hold up local metrics, insertion, or the next recording.
use crate::{
    application::{trainer_ai::SessionRequest, updates::activity},
    error::{AppError, AppResult},
    state::AppState,
    types::{
        LlmConnectionKind, LlmProfile, LlmProvider, Settings, SpeechLlmAssignment,
        SpeechLlmDataScope,
    },
};
use crossbeam_channel::{bounded, unbounded, Sender};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const MAX_WAITING: usize = 16;
const POLL: Duration = Duration::from_millis(100);

/// Bind queued work to the destination and data permission at capture time.
/// Do not enqueue transcript text, keys, or the full settings object.
#[derive(PartialEq)]
struct Permission {
    assignment: SpeechLlmAssignment,
    profile: Option<LlmProfile>,
}
impl Permission {
    fn capture(settings: &Settings) -> Self {
        let mut profile = settings.speech_analysis_profile().cloned();
        if let Some(profile) = profile.as_mut() {
            profile.api_key = None;
        }
        Self {
            assignment: settings.speech_analysis_llm.clone(),
            profile,
        }
    }

    fn allowed(&self, settings: &Settings) -> bool {
        settings.history_enabled
            && settings.analytics_enabled
            && settings.speech_trainer_enabled
            && self.assignment.enabled
            && *self == Self::capture(settings)
            && self.profile.as_ref().is_some_and(|p| {
                (p.connection != LlmConnectionKind::Cloud && p.provider != LlmProvider::OpenAi)
                    || self.assignment.cloud_consent
            })
    }
}

struct LocalJob {
    id: String,
    permission: Option<Permission>,
}
struct CoachingJob {
    id: String,
    permission: Permission,
    request: SessionRequest,
}
pub struct SpeechAnalysisQueue {
    local: Sender<LocalJob>,
    coaching: Sender<CoachingJob>,
}

impl SpeechAnalysisQueue {
    pub fn start(app: AppHandle) -> std::io::Result<Self> {
        let (local, receiver) = unbounded::<LocalJob>();
        let (coaching, jobs) = bounded::<CoachingJob>(MAX_WAITING);
        let worker = app.clone();
        if std::thread::Builder::new()
            .name("fono-coaching".into())
            .spawn(move || {
                for job in jobs {
                    // An isolated failed response must not terminate the worker.
                    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        coach(&worker, &job)
                    }));
                    if !matches!(outcome, Ok(Ok(true))) {
                        fail(&worker, &job.id);
                    }
                }
            })
            .is_err()
        {
            tracing::warn!("background coaching unavailable");
        }

        let worker = app.clone();
        let sender = coaching.clone();
        std::thread::Builder::new()
            .name("fono-speech-analysis".into())
            .spawn(move || {
                for job in receiver {
                    analyze_locally(&worker, job, &sender);
                }
            })?;

        let queue = Self { local, coaching };
        let repository = crate::history::for_app(&app);
        if repository.interrupt_pending_coaching().is_err() {
            tracing::warn!("could not retire interrupted coaching");
        }
        if let Ok(ids) = repository.pending_analysis_ids() {
            for id in ids {
                queue.enqueue(id);
            }
        }
        Ok(queue)
    }

    pub fn enqueue(&self, id: String) {
        self.submit(LocalJob {
            id,
            permission: None,
        });
    }

    pub fn enqueue_archived(&self, id: String, settings: &Settings) {
        let assignment = &settings.speech_analysis_llm;
        let permission =
            (assignment.enabled && assignment.automatic).then(|| Permission::capture(settings));
        self.submit(LocalJob { id, permission });
    }

    fn submit(&self, job: LocalJob) {
        if self.local.send(job).is_err() {
            tracing::warn!("local analysis unavailable");
        }
    }

    pub(crate) fn retry(&self, app: &AppHandle, id: String) -> AppResult<()> {
        let settings = app.state::<AppState>().settings();
        let permission = Permission::capture(&settings);
        if !permission.allowed(&settings) {
            return Err(AppError::Config(
                "Проверьте подключение речевого тренера".into(),
            ));
        }
        let request = SessionRequest::begin(&id)?;
        if !crate::history::for_app(app).retry_coaching(&id, &settings)? {
            return Err(AppError::Cancelled(
                "Диктовка недоступна для анализа".into(),
            ));
        }
        submit_coaching(
            app,
            &self.coaching,
            CoachingJob {
                id,
                request,
                permission,
            },
        );
        Ok(())
    }
}

fn submit_coaching(app: &AppHandle, sender: &Sender<CoachingJob>, job: CoachingJob) {
    if let Err(full) = sender.try_send(job) {
        fail(app, &full.into_inner().id);
    }
}

fn fail(app: &AppHandle, id: &str) {
    let Ok(_lease) = activity::lease() else {
        return;
    };
    if crate::history::for_app(app)
        .mark_recommendation_failed(id, "coaching_unavailable")
        .is_err()
    {
        tracing::warn!("could not save coaching status");
    }
}

fn analyze_locally(app: &AppHandle, job: LocalJob, sender: &Sender<CoachingJob>) {
    let Ok(_lease) = activity::lease() else {
        return;
    };
    let repository = crate::history::for_app(app);
    let Ok(Some(text)) = repository.pending_analysis_input(&job.id) else {
        return;
    };
    let analysis = crate::speech_metrics::analyze_russian_speech(&text);
    match repository.complete_analysis(&job.id, analysis) {
        Ok(true) => {
            let _ = app.emit("speech-analysis-changed", &job.id);
            if let Some(permission) = job.permission {
                if let Ok(request) = SessionRequest::begin(&job.id) {
                    submit_coaching(
                        app,
                        sender,
                        CoachingJob {
                            id: job.id,
                            permission,
                            request,
                        },
                    );
                } else {
                    fail(app, &job.id);
                }
            }
        }
        Ok(false) => {}
        Err(_) => {
            let _ = repository.mark_analysis_failed(&job.id, "storage_unavailable");
        }
    }
}

fn interactive(app: &AppHandle) -> bool {
    app.state::<crate::pipeline::Pipeline>()
        .current_operation()
        .is_some()
        || app
            .state::<crate::application::selection_capture::Runtime>()
            .is_active()
        || crate::application::dictation::workflow::has_pending(app)
}

fn interrupted() -> AppError {
    AppError::Cancelled("Разбор диктовки отменён".into())
}

async fn run_while_idle<T>(
    task: impl std::future::Future<Output = AppResult<T>>,
    busy: impl Fn() -> bool,
    cancelled: impl std::future::Future<Output = ()>,
) -> AppResult<T> {
    let preempt = async {
        loop {
            if busy() {
                return;
            }
            tokio::time::sleep(POLL).await;
        }
    };
    tokio::select! {
        biased;
        _ = cancelled => Err(interrupted()),
        _ = preempt => Err(interrupted()),
        value = task => value,
    }
}

fn coach(app: &AppHandle, job: &CoachingJob) -> AppResult<bool> {
    let token = &job.request.token;
    let mut quiet = 0;
    while quiet < 5 {
        if token.is_cancelled() {
            return Err(interrupted());
        }
        std::thread::sleep(POLL);
        if interactive(app) {
            quiet = 0;
        } else {
            quiet += 1;
        }
    }
    let _lease = activity::lease()?;
    let state = app.state::<AppState>();
    let (settings, revision) = {
        let settings = state.settings.lock();
        (settings.clone(), state.settings_revision())
    };
    if !job.permission.allowed(&settings) || token.is_cancelled() {
        return Err(interrupted());
    }
    let repository = crate::history::for_app(app);
    let Some((original, analysis, identity)) =
        repository.recommendation_input(&job.id, &settings)?
    else {
        return Ok(false);
    };
    let assignment = &settings.speech_analysis_llm;
    let profile = settings.speech_analysis_profile().ok_or_else(interrupted)?;
    let client = crate::llm::LlmClient::from_profile(profile, assignment.model.as_deref());
    let findings = (assignment.data_scope != SpeechLlmDataScope::MetricsOnly)
        .then_some(analysis.findings.as_slice());
    let text =
        (assignment.data_scope == SpeechLlmDataScope::OriginalText).then_some(original.as_str());
    let expired = || token.is_cancelled() || state.settings_revision() != revision;
    let result = tauri::async_runtime::block_on(run_while_idle(
        client.analyze_speech(&analysis, findings, text),
        || expired() || interactive(app),
        token.cancelled(),
    ))?;
    if expired() {
        return Err(interrupted());
    }
    // Recheck after acquiring the repository lock too. Never acquire the
    // settings mutex from inside the history transaction.
    repository.complete_recommendation_if_current(&job.id, &identity, result, &settings, expired)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn foreground_work_preempts_a_hung_provider_and_never_submits_when_busy() {
        let busy = std::cell::Cell::new(true);
        let guarded = run_while_idle(
            async { panic!("provider polled during capture") },
            || busy.get(),
            std::future::pending(),
        );
        let result: AppResult<()> = guarded.await;
        assert!(matches!(result, Err(AppError::Cancelled(_))));
        busy.set(false);
        let body = async {
            busy.set(true);
            std::future::pending::<AppResult<()>>().await
        };
        let result = tokio::time::timeout(
            Duration::from_secs(2),
            run_while_idle(body, || busy.get(), std::future::pending()),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(AppError::Cancelled(_))));
    }

    #[tokio::test]
    async fn cancellation_wins_over_a_late_success_and_errors_do_not_poison_next_job() {
        let result = run_while_idle(async { Ok(1) }, || false, std::future::ready(())).await;
        assert!(matches!(result, Err(AppError::Cancelled(_))));
        let result = run_while_idle(
            async { Err::<(), _>(AppError::Llm("test".into())) },
            || false,
            std::future::pending(),
        )
        .await;
        assert!(matches!(result, Err(AppError::Llm(_))));
        assert_eq!(
            run_while_idle(async { Ok(7) }, || false, std::future::pending())
                .await
                .unwrap(),
            7
        );
    }

    #[test]
    fn queued_permission_never_follows_changes_of_scope_or_destination() {
        let mut settings = Settings {
            history_enabled: true,
            analytics_enabled: true,
            speech_trainer_enabled: true,
            ..Settings::default()
        };
        settings.speech_analysis_llm.enabled = true;
        settings.speech_analysis_llm.profile_id = Some(settings.llm_profiles[0].id.clone());
        let original = Permission::capture(&settings);
        assert!(original.allowed(&settings));
        settings.speech_analysis_llm.data_scope = SpeechLlmDataScope::OriginalText;
        assert!(!original.allowed(&settings));
        settings.llm_profiles[0].connection = LlmConnectionKind::Cloud;
        assert!(!Permission::capture(&settings).allowed(&settings));
        settings.speech_analysis_llm.cloud_consent = true;
        let cloud = Permission::capture(&settings);
        assert!(cloud.allowed(&settings));
        settings.llm_profiles[0].base_url = "https://other.example.test/v1".into();
        assert!(!cloud.allowed(&settings));
        let disabled: SpeechLlmAssignment = serde_json::from_str("{}").unwrap();
        assert!(!disabled.enabled);
    }
}
