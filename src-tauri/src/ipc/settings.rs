//! IPC commands that atomically apply persisted settings and their runtime effects.

use std::collections::BTreeMap;

#[cfg(feature = "wake-word")]
use tauri::Emitter;
use tauri::{AppHandle, Manager, State};
mod wake;

use crate::error::{AppError, AppResult};
use crate::state::AppState;
use crate::stt::{SttHealth, SttReadiness};
use crate::types::{AccelerationCapabilities, Settings};
mod active;

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Settings {
    let mut settings = state.settings();
    settings.llm_api_key = None;
    for profile in &mut settings.llm_profiles {
        profile.api_key = None;
    }
    settings
}

#[tauri::command]
pub async fn get_acceleration_capabilities(app: AppHandle) -> AppResult<AccelerationCapabilities> {
    super::blocking::run(move || {
        let (cuda, vulkan) = crate::stt::worker_paths_for_app(&app).capabilities();
        Ok(AccelerationCapabilities { cuda, vulkan })
    })
    .await
}

#[tauri::command]
pub fn get_stt_readiness(app: AppHandle) -> SttReadiness {
    app.state::<crate::pipeline::Pipeline>().stt().readiness()
}

#[tauri::command]
pub async fn get_stt_health(app: AppHandle) -> AppResult<SttHealth> {
    // Health can reap a failed native worker and release its process/model.
    super::blocking::run(move || Ok(app.state::<crate::pipeline::Pipeline>().stt().health())).await
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    _state: State<'_, AppState>,
    settings: Settings,
) -> AppResult<()> {
    let activity = crate::application::updates::activity::lease()?;
    let transaction = crate::application::updates::settings_transaction(&app).await;
    tauri::async_runtime::spawn_blocking(move || {
        let _activity = activity;
        let _transaction = transaction;
        save_settings_blocking(&app, app.state::<AppState>().inner(), settings)
    })
    .await
    .map_err(|_| AppError::Internal("settings task failed".into()))?
}

fn save_settings_blocking(
    app: &AppHandle,
    state: &AppState,
    mut settings: Settings,
) -> AppResult<()> {
    settings.enforce_classic_dictation();
    settings.enforce_wake_availability();
    settings.migrate_processing_prompts();
    let old_settings = state.settings();
    settings.reconcile_stt_model(Some(&old_settings))?;
    // Update checks are owned by their explicit opt-in command. A stale full
    // settings form, including an older renderer, cannot silently change it.
    settings.update_checks_enabled = old_settings.update_checks_enabled;
    let _configuration = crate::application::capture_configuration::reserve_configuration(|| {
        if crate::application::dictation::workflow::is_busy(app) {
            return Err(AppError::Busy(
                "Сначала обработайте, вставьте или отмените ожидающую диктовку".into(),
            ));
        }
        active::validate(
            app.state::<crate::pipeline::Pipeline>()
                .current_operation()
                .is_some()
                || app
                    .state::<crate::pipeline::Pipeline>()
                    .has_active_service_operation()
                || app
                    .state::<crate::pipeline::Pipeline>()
                    .scheduler()
                    .is_busy()
                || {
                    let queue = app
                        .state::<crate::application::service_control::ServiceControl>()
                        .snapshot()
                        .snapshot
                        .queue;
                    queue.queued + queue.preparing + queue.transcribing > 0
                },
            &old_settings,
            &settings,
        )
    })?;
    let wake_settings_changed = wake::invalidate_changed(&mut settings, &old_settings);
    #[cfg(not(feature = "wake-word"))]
    let _ = wake_settings_changed;
    normalize_llm_profiles(&mut settings, &old_settings);
    validate_settings(&settings)?;
    if old_settings.audio_device_id != settings.audio_device_id {
        crate::application::wake_lira::shutdown(app);
    }
    #[cfg(feature = "wake-word")]
    if settings.wake_word_enabled {
        crate::application::wake_validation::ensure_profile_can_activate(&settings)?;
    }
    let shortcuts_changed = old_settings.hotkey != settings.hotkey
        || old_settings.dictation_trigger != settings.dictation_trigger
        || old_settings.hotkey_mode != settings.hotkey_mode
        || old_settings.command_hotkey != settings.command_hotkey;
    let shortcuts_changed = shortcuts_changed
        || old_settings.selection_capture_enabled != settings.selection_capture_enabled
        || old_settings.selection_hotkey != settings.selection_hotkey;
    let model_changed = old_settings.stt_source != settings.stt_source
        || (settings.stt_source == crate::types::SttSource::FonoServer
            && old_settings.remote_stt != settings.remote_stt)
        || (settings.stt_source == crate::types::SttSource::Local
            && (old_settings.whisper_model_path != settings.whisper_model_path
                || old_settings.stt_model != settings.stt_model
                || old_settings.acceleration != settings.acceleration));

    let previous_secrets = profile_secret_snapshot(&old_settings, &settings)?;
    let persisted_settings = match prepare_secret_update(settings, &old_settings) {
        Ok(settings) => settings,
        Err(error) => {
            let _ = restore_profile_secrets(&previous_secrets);
            return Err(error);
        }
    };

    let mut model_rollback = model_changed.then(|| {
        crate::application::models::SelectionRollback::new(
            app.state::<crate::pipeline::Pipeline>().stt().clone(),
            old_settings.clone(),
            crate::stt::worker_paths_for_app(app),
        )
    });
    let mut prepared_recovery = None;
    if model_changed {
        app.state::<crate::pipeline::Pipeline>()
            .stt()
            .reset_recovery_budget();
        if persisted_settings.recognition_model_id().is_some()
            || old_settings.stt_source != persisted_settings.stt_source
        {
            let stt = app.state::<crate::pipeline::Pipeline>().stt().clone();
            let acceleration = persisted_settings.acceleration;
            let worker_paths = crate::stt::worker_paths_for_app(app);
            let prepared = (|| {
                stt.ensure_configured(
                    &persisted_settings,
                    &worker_paths,
                    &fono_core::OperationCancellation::default(),
                )?;
                let Some(model) = persisted_settings
                    .selected_stt_model()
                    .filter(|_| persisted_settings.stt_source == crate::types::SttSource::Local)
                else {
                    return Ok(None);
                };
                Ok(
                    stt.prepared_recovery_selection(&crate::stt::RecoverySelection {
                        model_path: model.local_path.into(),
                        acceleration,
                        worker_paths,
                    }),
                )
            })();
            match prepared {
                Ok(prepared) => prepared_recovery = prepared,
                Err(error) => {
                    let _ = restore_profile_secrets(&previous_secrets);
                    return Err(error);
                }
            }
        }
    }

    // No awaits remain after registration: cancellation during model
    // preparation cannot leave new shortcuts paired with old persisted values.
    if shortcuts_changed {
        if let Err(error) =
            crate::application::hotkeys::register_all_shortcuts(app, &persisted_settings)
        {
            tracing::warn!(%error, "trigger registration rejected");
            let rollback = restore_shortcuts(app, &old_settings);
            let _ = restore_profile_secrets(&previous_secrets);
            return Err(AppError::Config(format!(
                "Не удалось включить новые триггеры. Сочетание может быть занято в Windows. {rollback}"
            )));
        }
    }

    #[cfg(feature = "wake-word")]
    let wake_reconfigured = old_settings.wake_word_enabled != persisted_settings.wake_word_enabled
        || (persisted_settings.wake_word_enabled && wake_settings_changed);
    #[cfg(feature = "wake-word")]
    if wake_reconfigured {
        let config = match crate::application::wake::settings_to_wake_config(&persisted_settings) {
            Ok(config) => config,
            Err(error) => {
                let _ = restore_profile_secrets(&previous_secrets);
                if shortcuts_changed {
                    let _ = restore_shortcuts(app, &old_settings);
                }
                return Err(error);
            }
        };
        if let Err(error) = app
            .state::<fono_wake::WakeWordHandle>()
            .update_config(config)
        {
            let _ = restore_profile_secrets(&previous_secrets);
            if shortcuts_changed {
                let _ = restore_shortcuts(app, &old_settings);
            }
            return Err(AppError::Config(format!(
                "Не удалось подготовить новые настройки wake word: {error}"
            )));
        }
    }

    let autostart_changed = old_settings.autostart != persisted_settings.autostart;
    let persist_result = if autostart_changed {
        crate::autostart::set_enabled(persisted_settings.autostart)
    } else {
        Ok(())
    }
    .and_then(|_| state.persist_settings_delta(&old_settings, &persisted_settings));
    let persisted_settings = match persist_result {
        Ok(settings) => settings,
        Err(error) => {
            if autostart_changed {
                let _ = crate::autostart::set_enabled(old_settings.autostart);
            }
            let secret_rollback = restore_profile_secrets(&previous_secrets);
            #[cfg(feature = "wake-word")]
            if wake_reconfigured {
                if let Ok(config) = crate::application::wake::settings_to_wake_config(&old_settings)
                {
                    let _ = app
                        .state::<fono_wake::WakeWordHandle>()
                        .update_config(config);
                }
            }
            if shortcuts_changed {
                let rollback = restore_shortcuts(app, &old_settings);
                return Err(AppError::Config(format!(
                    "Не удалось сохранить новые настройки: {error}. {rollback} {secret_rollback}"
                )));
            }
            return Err(AppError::Config(format!(
                "Не удалось сохранить новые настройки: {error}. {secret_rollback}"
            )));
        }
    };
    if let Some(rollback) = &mut model_rollback {
        rollback.commit();
    }
    if persisted_settings.stt_source != crate::types::SttSource::FonoServer
        || persisted_settings
            .remote_stt
            .as_ref()
            .map_or(true, |remote| remote.ssh.is_none())
    {
        crate::application::ssh_tunnel::shutdown();
    }
    if let Some(prepared) = prepared_recovery {
        app.state::<crate::pipeline::Pipeline>()
            .stt()
            .acknowledge_recovery_selection(prepared);
    }

    if let Err(error) = delete_removed_profile_secrets(&old_settings, &persisted_settings) {
        tracing::error!(%error, "could not delete removed LLM profile credentials");
        return Err(AppError::Config(format!(
            "Настройки сохранены, но не удалось удалить ключ удалённого LLM-профиля: {error}"
        )));
    }

    let audio_cleanup = crate::application::audio_recovery::maintain(app, &persisted_settings);
    if let Err(error) = crate::history::for_app(app).maintain(&persisted_settings) {
        tracing::error!(%error, "could not apply dictation analytics privacy policy");
        return Err(AppError::Config(format!(
            "Настройки сохранены, но не удалось применить правила хранения аналитики: {error}"
        )));
    }

    crate::verbose::set_verbose(persisted_settings.verbose_logging);
    crate::events::emit_settings(app, &persisted_settings);
    audio_cleanup?;
    #[cfg(feature = "wake-word")]
    if wake_settings_changed {
        crate::events::emit_wake_status(app, crate::events::WakeStatusV1::Paused);
        let _=app.emit("wake-word-configuration-invalidated",wake::WakeConfigurationInvalidated{
            reason:"configuration_changed",
            message:"Настройки пробуждения изменились. Фраза выключена: настройте и проверьте её заново.",
        });
    }
    crate::pipeline::sync_overlay_window(app, app.state::<crate::pipeline::Pipeline>().state());
    tracing::info!(
        "settings saved: model={:?}, lang={}",
        persisted_settings.whisper_model_path,
        persisted_settings.language
    );

    Ok(())
}

fn prepare_secret_update(mut settings: Settings, old_settings: &Settings) -> AppResult<Settings> {
    normalize_llm_profiles(&mut settings, old_settings);

    let submitted_secret = settings
        .llm_api_key
        .take()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    if let Some(value) = submitted_secret {
        if let Some(default) = settings
            .llm_profiles
            .iter_mut()
            .find(|profile| profile.id == crate::types::LlmProfile::DEFAULT_ID)
        {
            default.api_key = Some(value);
            default.has_api_key = true;
        }
    }

    for profile in &mut settings.llm_profiles {
        let submitted_secret = profile
            .api_key
            .take()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty());
        match submitted_secret {
            Some(value) => {
                crate::secrets::store_llm_profile_api_key(&profile.id, &value)?;
                profile.has_api_key = true;
            }
            None if profile.has_api_key => {
                profile.has_api_key =
                    crate::secrets::load_llm_profile_api_key(&profile.id)?.is_some();
            }
            None => {
                crate::secrets::delete_llm_profile_api_key(&profile.id)?;
                profile.has_api_key = false;
            }
        }
    }
    mirror_default_profile_to_legacy(&mut settings);
    Ok(settings)
}

fn normalize_llm_profiles(settings: &mut Settings, old_settings: &Settings) {
    // Existing UI clients send only the legacy fields. Keep all named profiles
    // intact and mirror those fields into the default profile for compatibility.
    if settings.llm_profiles.is_empty() {
        settings.llm_profiles = old_settings.llm_profiles.clone();
        settings.migrate_llm_profiles();
        let provider = settings.llm_provider;
        let base_url = settings.llm_base_url.clone();
        let model = settings.llm_model.clone();
        let has_api_key = settings.has_llm_api_key;
        let connection = if matches!(provider, crate::types::LlmProvider::OpenAi) {
            crate::types::LlmConnectionKind::Cloud
        } else {
            crate::types::LlmConnectionKind::Local
        };
        if let Some(default) = settings
            .llm_profiles
            .iter_mut()
            .find(|profile| profile.id == crate::types::LlmProfile::DEFAULT_ID)
        {
            default.provider = provider;
            default.base_url = base_url;
            default.model = model;
            default.connection = connection;
            default.has_api_key = has_api_key;
        }
    } else {
        settings.migrate_llm_profiles();
    }
}

fn mirror_default_profile_to_legacy(settings: &mut Settings) {
    let Some(profile) = settings
        .llm_profiles
        .iter()
        .find(|profile| profile.id == crate::types::LlmProfile::DEFAULT_ID)
    else {
        return;
    };
    settings.llm_provider = profile.provider;
    settings.llm_base_url = profile.base_url.clone();
    settings.llm_model = profile.model.clone();
    settings.has_llm_api_key = profile.has_api_key;
}

fn profile_secret_snapshot(
    old_settings: &Settings,
    submitted_settings: &Settings,
) -> AppResult<BTreeMap<String, Option<String>>> {
    let ids = old_settings
        .llm_profiles
        .iter()
        .chain(submitted_settings.llm_profiles.iter())
        .map(|profile| profile.id.as_str())
        .chain(std::iter::once(crate::types::LlmProfile::DEFAULT_ID));
    let mut snapshot = BTreeMap::new();
    for id in ids {
        if !snapshot.contains_key(id) {
            snapshot.insert(id.to_owned(), crate::secrets::load_llm_profile_api_key(id)?);
        }
    }
    Ok(snapshot)
}

fn delete_removed_profile_secrets(
    old_settings: &Settings,
    persisted_settings: &Settings,
) -> AppResult<()> {
    for profile in &old_settings.llm_profiles {
        let still_exists = persisted_settings
            .llm_profiles
            .iter()
            .any(|candidate| candidate.id == profile.id);
        if !still_exists {
            crate::secrets::delete_llm_profile_api_key(&profile.id)?;
        }
    }
    Ok(())
}

fn restore_profile_secrets(previous: &BTreeMap<String, Option<String>>) -> String {
    let failed = previous.iter().find_map(|(id, value)| {
        let result = match value {
            Some(value) => crate::secrets::store_llm_profile_api_key(id, value),
            None => crate::secrets::delete_llm_profile_api_key(id),
        };
        result.err().map(|error| (id, error))
    });
    match failed {
        None => "Предыдущие API keys восстановлены.".into(),
        Some((id, error)) => {
            tracing::error!(%error, profile_id = id, "failed to roll back LLM API key");
            format!("Не удалось восстановить API key профиля {id}: {error}")
        }
    }
}

#[tauri::command]
pub async fn save_overlay_position(app: AppHandle, x: i32, y: i32) -> AppResult<()> {
    crate::overlay::save_position(&app, x, y).await
}

fn validate_settings(settings: &Settings) -> AppResult<()> {
    settings.validate_recording_sounds()?;
    settings.validate_toggle_auto_stop()?;
    crate::application::application_profiles::validate(&settings.application_profiles)?;
    settings.validate_stt_preferences()?;
    crate::types::DecodingOptions {
        strategy: settings.whisper_decoding,
        threads: settings.whisper_threads,
    }
    .validate()
    .map_err(AppError::Config)?;
    settings.processing_prompts.validate()?;
    crate::application::personal_dictionary::validate(&settings.personal_dictionary_entries)?;
    crate::application::snippets::validate(&settings.snippets)?;
    crate::overlay::validate_appearance(settings.overlay_scale, settings.overlay_opacity)?;
    crate::application::hotkeys::validation::validate(settings)?;
    if !settings.wake_word_threshold.is_finite()
        || !settings.wake_word_sensitivity.is_finite()
        || !settings.wake_word_vad_threshold.is_finite()
        || !settings.wake_dictation_speech_threshold.is_finite()
    {
        return Err(AppError::Config(
            "Параметры wake word должны быть конечными числами".into(),
        ));
    }
    if !(1..=3650).contains(&settings.history_retention_days) {
        return Err(AppError::Config(
            "History retention must be between 1 and 3650 days".into(),
        ));
    }
    if !(1..=365).contains(&settings.analytics_retention_days) {
        return Err(AppError::Config(
            "Срок хранения аналитики должен быть от 1 до 365 дней".into(),
        ));
    }
    let mut ids = std::collections::BTreeSet::new();
    for profile in &settings.llm_profiles {
        let valid_id = !profile.id.is_empty()
            && profile.id.len() <= 64
            && profile
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
        if !valid_id || !ids.insert(profile.id.as_str()) || profile.name.trim().is_empty() {
            return Err(AppError::Config(
                "Каждому LLM-профилю нужны уникальный id и название".into(),
            ));
        }
        if profile.base_url.trim().is_empty() {
            return Err(AppError::Config(
                "URL LLM-профиля не может быть пустым".into(),
            ));
        }
    }
    for id in [
        settings.text_correction_llm.profile_id.as_deref(),
        settings.speech_analysis_llm.profile_id.as_deref(),
    ]
    .into_iter()
    .flatten()
    {
        if !ids.contains(id) {
            return Err(AppError::Config("Выбран неизвестный LLM-профиль".into()));
        }
    }
    if settings.speech_analysis_llm.enabled && settings.speech_analysis_llm.profile_id.is_none() {
        return Err(AppError::Config(
            "Для LLM-анализа речи выберите профиль".into(),
        ));
    }
    if let Some(profile) = settings.speech_analysis_profile() {
        if profile.connection == crate::types::LlmConnectionKind::Cloud
            && settings.speech_analysis_llm.enabled
            && settings.speech_analysis_llm.data_scope
                != crate::types::SpeechLlmDataScope::MetricsOnly
            && !settings.speech_analysis_llm.cloud_consent
        {
            return Err(AppError::Config(
                "Для отправки фрагментов или текста в облачный LLM требуется согласие".into(),
            ));
        }
    }
    #[cfg(feature = "wake-word")]
    if settings.wake_word_enabled {
        let wake_config = crate::application::wake::settings_to_wake_config(settings)?;
        fono_wake::validate_config(&wake_config)
            .map_err(|error| AppError::Config(format!("Некорректная wake phrase: {error}")))?;
    }
    Ok(())
}

fn restore_shortcuts(app: &AppHandle, settings: &Settings) -> String {
    match crate::application::hotkeys::register_all_shortcuts(app, settings) {
        Ok(()) => "Старые значения восстановлены.".to_string(),
        Err(error) => {
            tracing::error!("failed to restore previous shortcuts: {error}");
            "Не удалось восстановить старые горячие клавиши. Сохраните настройки заново или перезапустите Fono.".into()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoding_preferences_accept_fast_legacy_and_bounded_opt_in_values() {
        let mut settings = Settings::default();
        assert_eq!(
            settings.whisper_decoding,
            crate::types::DecodingStrategy::Fast
        );
        assert_eq!(settings.whisper_threads, None);
        for threads in [Some(1), Some(8), None] {
            settings.whisper_threads = threads;
            settings.whisper_decoding = crate::types::DecodingStrategy::Accurate;
            assert!(validate_settings(&settings).is_ok());
        }
        for threads in [0, 9, 255] {
            settings.whisper_threads = Some(threads);
            assert!(validate_settings(&settings).is_err());
        }
    }

    #[test]
    fn settings_validation_rejects_duplicate_hotkeys() {
        let mut settings = Settings::default();
        settings.command_hotkey = settings.hotkey.clone();

        assert!(validate_settings(&settings).is_err());
    }

    #[cfg(feature = "wake-word")]
    #[test]
    fn settings_validation_rejects_unsupported_sherpa_phrase() {
        let settings = Settings {
            wake_word_enabled: true,
            wake_backend: crate::types::WakeWordBackend::SherpaOnnx,
            wake_word: "привет фоно".into(),
            ..Settings::default()
        };

        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn settings_validation_accepts_disabled_legacy_backend_settings() {
        let settings = Settings {
            wake_backend: crate::types::WakeWordBackend::SherpaOnnx,
            wake_word: "рамзи".into(),
            ..Settings::default()
        };

        assert!(validate_settings(&settings).is_ok());
    }

    #[test]
    fn frozen_legacy_backend_profiles_round_trip_without_blocking_unrelated_saves() {
        for backend in ["sherpa_onnx", "whisper_experimental"] {
            // Persisted settings have already passed the independent LLM
            // migration. Keep that valid baseline while replacing wake fields.
            let mut snapshot = serde_json::to_value(Settings::default()).unwrap();
            let legacy_wake = serde_json::json!({
                "wake_backend": backend,
                "wake_word_enabled": true,
                "wake_word": "saved legacy phrase",
                "wake_calibration_profile": {
                    "backend": backend,
                    "model_version": "saved-legacy-model",
                    "phrase": "saved legacy phrase",
                    "graph": "saved-profile-binding",
                    "threshold": 0.5,
                    "sensitivity": 0.5,
                    "vad_threshold": 0.015,
                    "completed_at": "2026-10-16T12:00:00Z",
                    "accepted_samples": 5,
                    "rejected_samples": 0,
                    "average_rms": 0.1,
                    "average_peak": 0.3,
                    "average_active_ms": 800
                }
            });
            snapshot
                .as_object_mut()
                .unwrap()
                .extend(legacy_wake.as_object().unwrap().clone());
            let mut settings: Settings = serde_json::from_value(snapshot).unwrap();
            let profile = serde_json::to_value(&settings.wake_calibration_profile).unwrap();
            settings.enforce_wake_availability();
            settings.autostart = !settings.autostart;
            assert!(!settings.wake_word_enabled);
            let validation = validate_settings(&settings);
            assert!(validation.is_ok(), "{validation:?}");
            assert_eq!(settings.wake_word, "saved legacy phrase");
            let saved: Settings =
                serde_json::from_value(serde_json::to_value(settings).unwrap()).unwrap();
            assert_eq!(
                serde_json::to_value(saved.wake_calibration_profile).unwrap(),
                profile
            );
        }
    }

    #[test]
    fn settings_validation_rejects_non_finite_wake_values() {
        let settings = Settings {
            wake_word_threshold: f32::NAN,
            ..Settings::default()
        };

        assert!(validate_settings(&settings).is_err());
    }

    #[test]
    fn settings_validation_accepts_defaults() {
        assert!(validate_settings(&Settings::default()).is_ok());
    }
}
