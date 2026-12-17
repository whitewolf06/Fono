# Сторонние компоненты Fono

Корневой [MIT](LICENSE) распространяется на собственный код и документацию Fono.
Сторонние библиотеки, модели, runtime и исходники сохраняют свои лицензии и
copyright notices. Наличие MIT у Fono не означает, что весь установщик имеет одну
лицензию. Название и графика описаны в [отдельных условиях](licenses/BRAND.md).

Реестр зависимостей и контрольные суммы нативных файлов обновлены 17 декабря
2026 года. Здесь отдельно перечислены зависимости из lock-файлов, файлы для
сборки Windows и загружаемые модели. Для каждого выпуска нужно сверить состав
пакетов и проверить, какие уведомления получит пользователь.

## Полные тексты и воспроизводимый реестр

- [Инвентарь npm и Cargo](licenses/dependency-inventory.json) содержит точные
  версии из `package-lock.json`, `Cargo.lock` и
  `tools/fono-setup/Cargo.lock`, заявленные SPDX-выражения, пути notices внутри
  пакетов и SHA-256 исходных текстов. Выражения `OR` и `AND` сохранены как у автора.
- [Собранные полные notices](licenses/dependency-notices.txt) содержат тексты из
  доступных локальных пакетов и vendored whisper.cpp. По SHA-256 из JSON можно
  найти нужный текст. Сохранены в том числе вложенные лицензии Opus и других
  native-исходников; это не только список лицензий верхнего уровня.
- [Источники дополнительных текстов](licenses/upstream-sources.json) связывают
  файлы `licenses/upstream/` с upstream URL, версиями и хэшами снимков.
- [Native-файлы и модели](licenses/native-inventory.json) содержат отдельные
  хэши и состояние проверки. Снимок локальных DLL не является подтверждением
  состава ранее опубликованного установщика.

Полный lock-инвентарь включает build/dev-зависимости, optional npm-пакеты и
другие ОС/архитектуры. Они не объявляются поставляемыми Windows-компонентами.
`dev`, `optional`, `os`, `cpu` и `sourceStatus` помогают отделить npm-пакеты;
Cargo lock сам по себе не определяет использованные features и linked objects.
Отсутствующий локальный notice отмечен в `issues` как пробел доказательств,
а не автоматически как нарушение в распространяемом бинарнике.

Обновление без сборки и загрузки пакетов, Python 3.11+:

```powershell
python scripts/license-inventory.py --write
python scripts/license-inventory.py --check
python scripts/license-inventory.test.py
```

`--check` сверяет SHA-256 трёх lock-файлов, собранных текстов и каждого
файла из `licenses/upstream/` с сохранёнными значениями.
Успешная проверка не закрывает записанные в JSON пробелы. После изменения lock
нужно повторить сбор текстов из установленных пакетов и Cargo cache.

## Основные библиотеки приложения

| Компонент                         | Зафиксированная версия  | Лицензия и notices                                                                                                                                                                                                                                                    |
| --------------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Vue / Vue Router                  | 3.5.13 / 4.6.3          | MIT; полные notices включены в собранные тексты                                                                                                                                                                                                                       |
| Tauri API                         | 2.11.1                  | Apache-2.0 OR MIT; полные notices включены                                                                                                                                                                                                                            |
| WhiteUI `@whitelife-core/ui-kit`  | 0.6.0                   | Установленный `package.json` и lock заявляют MIT; полного LICENSE/copyright notice в пакете и проверенном локальном upstream нет. Требуется notice владельца WhiteUI                                                                                                  |
| Tauri / global-shortcut / updater | 2.11.5 / 2.3.2 / 2.12.0 | Apache-2.0 OR MIT; точные тексты и остальные crates перечислены в Cargo-инвентаре                                                                                                                                                                                     |
| whisper-rs / whisper-rs-sys       | 0.16.0 / 0.15.0         | Rust bindings: Unlicense. Включённый whisper.cpp имеет отдельный MIT ggml authors; сохранён из содержимого crate                                                                                                                                                      |
| Symphonia и включённые codecs     | 0.5.5                   | MPL-2.0; [полный текст](licenses/upstream/symphonia-0.5.5-MPL-2.0.txt), [исходники v0.5.5](https://github.com/pdeljanov/Symphonia/tree/v0.5.5). Изменения этих файлов сохраняют MPL; исходный код компонента должен оставаться доступным получателю согласно лицензии |
| audiopus / audiopus_sys           | 0.2.0 / 0.1.8           | ISC для bindings; bundled Opus сохраняет собственный BSD-style `COPYING`, включённый в собранные notices                                                                                                                                                              |
| WebView2 Rust bindings            | webview2-com 0.38.2     | MIT; [notice точного исходного commit crate](licenses/upstream/webview2-rs-0.38.2-MIT.txt). Это не лицензия Microsoft WebView2 Runtime                                                                                                                                |

Для `@vue/devtools-api` 6.6.4 в npm-пакете нет полного текста лицензии.
[MIT с указанием автора](licenses/upstream/vue-devtools-api-6.6.4-MIT.txt)
сохранена из репозитория Vue Devtools на теге этой версии.

По решению владельца точный оригинальный tarball WhiteUI 0.6.0 включён в
`vendor/whiteui`; `npm ci` больше не требует доступа к GitHub Packages.
[Provenance пакета](vendor/whiteui/README.md) фиксирует исходные байты и хэши.
В архиве и на теге `v0.6.0` полный текст MIT с указанием правообладателя
отсутствует. Владелец библиотеки отложил этот вопрос до её отдельного обновления.

## Native-библиотеки и GPU

Vulkan worker использует отдельный submodule
`ggml-org/whisper.cpp@7695a5331230c585f5ce92291c4256973985ae5a`, а Rust bindings
содержат свою копию whisper.cpp. Обе копии имеют MIT, но notices и годы copyright
у них различаются и сохранены отдельно. В ggml также есть MIT-код Mozilla
Foundation (llamafile) и алгоритм YaRN Jeffrey Quesnelle/Bowen Peng; дополнительные
уведомления сохранены в `licenses/upstream/` и не заменены MIT Fono.

Sherpa wrappers `sherpa-onnx`/`sherpa-onnx-sys` 1.13.4 и основной upstream имеют
[Apache-2.0](licenses/upstream/sherpa-onnx-1.13.4-APACHE-2.0.txt). Это не исчерпывает
состав native DLL. Зафиксированный архив в `scripts/ci-native-dependencies.json`
и release-подготовка поставляют `sherpa-onnx-c-api.dll`,
`sherpa-onnx-cxx-api.dll`, `onnxruntime.dll`, `onnxruntime_providers_shared.dll`.
Проверенные локальные ORT DLL сообщают версию **1.27.0**; сохранены её
[MIT](licenses/upstream/onnxruntime-1.27.0-MIT.txt) и полный
[ThirdPartyNotices](licenses/upstream/onnxruntime-1.27.0-ThirdPartyNotices.txt).
Перечень ORT notices общий для upstream; он не доказывает включение каждого
перечисленного provider в эти DLL.

Важный остаток по Sherpa: [CMake v1.13.4](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.4/CMakeLists.txt)
включает TTS по умолчанию. [Рецепт espeak](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.4/cmake/espeak-ng-for-piper.cmake)
фиксирует `ed530aa113046142eb5115cf2fc9157854d0ffe1` и статически собирает его для
shared Sherpa; [piper-phonemize](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.4/cmake/piper-phonemize.cmake)
имеет MIT. В подготовленном `sherpa-onnx-c-api.dll` обнаружены строки eSpeak NG и
phonemization. Сохранены [GPL v3 espeak](licenses/upstream/espeak-ng-ed530aa-GPL-3.0.txt)
и [MIT piper](licenses/upstream/piper-phonemize-f3ff95a-MIT.txt). Нужна проверка
точного build provenance архива, соответствующего исходного кода и условий
распространения составной DLL. Отключённый WakeWord или неиспользуемый TTS сами по
себе не удаляют код из бинарника. Этот вопрос нельзя закрыть добавлением MIT Fono.

CUDA worker копирует `cublas64_13.dll`, `cublasLt64_13.dll`, `cudart64_13.dll` из
CUDA Toolkit. Локальный toolkit и CI pin — **13.3.1**; у отдельных библиотек свои
номера версий, записанные в native-инвентаре. Они остаются proprietary NVIDIA
redistributables, а не MIT. Сохранены точные установленные
[EULA](licenses/upstream/NVIDIA-CUDA-13.3.1-EULA.txt) и
[LICENSE/third-party terms](licenses/upstream/NVIDIA-CUDA-13.3.1-third-party.txt).
В Windows [сборщик пакета](scripts/cuda-package.py) помещает процесс CUDA,
три DLL и тексты лицензий в отдельный архив. Процесс `fono-stt-cuda-worker.exe`
напрямую использует cuBLAS. В [контейнере сервера](packaging/docker/Dockerfile.cuda)
библиотеки предоставляет образ NVIDIA. [Сценарий сборки](packaging/docker/build-cuda.sh)
отдельно собирает сервер и процесс распознавания, чтобы сервер не зависел
от CUDA при запуске.

Условия [CUDA 13.3.1 для Windows](https://docs.nvidia.com/cuda/archive/13.3.1/eula/index.html)
и [CUDA 12.8.1 для Linux](https://docs.nvidia.com/cuda/archive/12.8.1/eula/index.html)
разрешают распространять перечисленные в приложении A файлы Runtime и BLAS
при соблюдении раздела 1.1.2. Пункт 1.2(5) запрещает распространять действие
открытой лицензии на сам SDK. Это важно при смене лицензии Fono. Например,
для [GPLv3](https://gcc.gnu.org/onlinedocs/libstdc++/manual/appendix_gpl.html)
надо установить границы общей программы, проверить применимость исключений
и обеспечить доступ к соответствующим исходникам. Наличие отдельного процесса
само по себе этот вопрос не решает.

Vulkan SDK 1.4.350.0 используется для сборки. Worker разрешает Vulkan через
установленный графический драйвер; текущий staging не копирует Vulkan SDK или
драйвер целиком. При добавлении loader/runtime DLL понадобятся их собственные
notices; лицензия whisper.cpp их не покрывает.

## Модели и данные

| Артефакт                                                           | Поставка                                                                                      | Отдельная лицензия/основание                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whisper tiny, base, small, medium, large-v3, large-v3-turbo в GGML | Загружаются отдельно с `ggerganov/whisper.cpp`, в Git отсутствуют                             | OpenAI [явно лицензирует код и model weights по MIT](https://github.com/openai/whisper#license); [полный notice](licenses/upstream/whisper-openai-MIT.txt)                                                                                                                   |
| Silero VAD `silero_vad.onnx`                                       | Включён в ресурсы, SHA-256 `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6` | [Silero VAD MIT, Silero Team](licenses/upstream/silero-vad-MIT.txt); это репозиторий `silero-vad`, не другие Silero STT/TTS модели                                                                                                                                           |
| T-one RU `sherpa-onnx-streaming-t-one-russian-2025-09-08`          | Отдельно загружаемый pinned wake/streaming archive; WakeWord выключен                         | Apache-2.0, Copyright 2025 T-Software DC; [notice](licenses/upstream/t-one-APACHE-2.0-notice.txt), [полный Apache-2.0](licenses/upstream/icefall-APACHE-2.0.txt), [model card явно включает pretrained models](https://huggingface.co/t-tech/T-one)                          |
| EN `sherpa-onnx-streaming-zipformer-en-2023-06-26`                 | Отдельно загружаемый pinned archive                                                           | Apache-2.0 в [model card издателя](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26); сохранена также декларация из README локального model pack                                                                                              |
| KWS `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01`         | Исторический архив; backend и downloader удалены в W-01                                       | README локального model pack заявляет Apache License 2.0 и происхождение icefall/GigaSpeech; [модель издателя](https://www.modelscope.cn/models/pkufool/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01), [полный Apache-2.0](licenses/upstream/icefall-APACHE-2.0.txt) |

Archive URL и хэши двух исследовательских streaming packs сохраняются в
`crates/fono-wake/src/models.rs`. GigaSpeech KWS удалён в W-01; его
историческая декларация доступна в [исходниках v0.7.0](https://github.com/whitewolf06/fono/blob/e91f201eb96fab40151a9d228fecab5c2b18f6a9/crates/fono-wake/src/models.rs). Лицензия icefall на тренировочный код
сама по себе не лицензирует любые обученные веса или исходные датасеты. Здесь
модельные декларации проверены отдельно; тренировочные датасеты и sample WAV не
объявляются MIT Fono. Для перераспространения тестовых WAV/нового корпуса нужна
проверка их собственных условий. RU archive содержит LICENSE; EN pack в
исследовательском downloader не требует отдельного LICENSE-файла — notices нужно сохранять
при подготовке распространяемого набора моделей.

## Кандидаты обучения WakeWord — W-03 / FONO-144

Проверка источников от 21 октября 2026 года. Скрипты
[`tools/wake-training`](tools/wake-training/README.md) сейчас используют только
Python stdlib и общий валидатор Fono. Ни перечисленные ниже пакеты, ни веса,
голоса или датасеты этим этапом не установлены и не включены в приложение.

- [LiveKit WakeWord @95448a7](https://github.com/livekit/livekit-wakeword/tree/95448a7559c453fcd87645bd67b247ffb45f85b0)
  заявляет Apache-2.0 для проекта. Это кандидат обучающего кода;
  его сторонние зависимости, bundled feature weights и загружаемые данные
  требуют отдельного точного инвентаря перед использованием/распространением.
- [openWakeWord](https://github.com/dscripka/openWakeWord#license) разделяет
  Apache-2.0 для кода и CC BY-NC-SA 4.0 для включённых pretrained detectors.
  В описании архитектуры Google speech embedding указан как Apache-2.0,
  но условия конкретных конвертированных `melspectrogram.onnx` и
  `embedding_model.onnx` нельзя автоматически приравнять к лицензии кода.
  [Вопрос автору #338](https://github.com/dscripka/openWakeWord/issues/338)
  на дату проверки остаётся открытым без разъяснения правообладателя.
  Распространение этих точных байтов как permissive не утверждено.
- [VoxCPM2, model card издателя](https://huggingface.co/openbmb/VoxCPM2)
  заявляет Apache-2.0 и поддержку RU/EN; [код VoxCPM](https://github.com/OpenBMB/VoxCPM)
  имеет собственный Apache-2.0 LICENSE. Это кандидат синтеза без reference voice.
  Точный model revision/веса, optional normalizer/denoiser и условия будущих
  синтетических данных ещё не зафиксированы. Голос владельца не клонировался.
- Piper/голоса, ACAV100M features, MUSAN и RIR из upstream setup **не выбраны**.
  Apache обучающей библиотеки не лицензирует эти источники. Автозагрузки и
  включение их в Fono не выполнялись. Для каждого будущего источника нужны
  его декларация, pinned origin/SHA256, применимые ограничения и атрибуция.

Готовой Fono phrase-модели и её лицензии пока нет. Эти ссылки фиксируют
состояние проверки кандидатов и не заменяют согласование точных артефактов.

### Локальный обучающий прогон 22 октября

Обновление исследовательского WakeWord pipeline, 22 октября 2026 года:
`tools/wake-training/synthesize_candidate.py` использует отдельно установленный
VoxCPM 2.0.3 и точные локальные веса VoxCPM2 revision
`32279effe8c19989596f05d353d1447f51d9e915`; размеры и проверки файлов —
[`voxcpm2.json`](tools/wake-training/voxcpm2.json). Издатель модели указывает
Apache-2.0, установленный пакет кода содержит Apache-2.0 LICENSE. Применены
текстовые voice designs без reference audio, denoiser и normalizer.
Синтетические WAV и обученный экспериментальный head сохранены только локально;
в приложение, Git и release не включены. Собственный log-mel frontend не
использует openWakeWord/Google embedding. Прямые исследовательские Python
зависимости перечислены в `requirements-candidate.txt`, а не в runtime Fono.
Это обновляет состояние подготовки от 21 октября выше; не утверждает права
на распространение будущего полного artifact. Подробности и ограничения —
[`CANDIDATE.md`](tools/wake-training/CANDIDATE.md).

В v0.7.70 теми же закреплёнными TTS assets подготовлены отдельные русские
образцы «Привет, Лира», без reference audio. В train также явно включены
20 публичных RU/EN PCM replay FLEURS, CC-BY-4.0, revision
`437d9e667fa3a2a08a1957f810bf2c3b5050d221`; upstream test назначен wake train,
FLEURS не считается независимым wake test. Условия и источники FLEURS
сохранены в [описании проверочного корпуса](src-tauri/tests/fixtures/stt-quality/README.md).
Личные записи владельца остаются только dev. Кандидат не принят и не
поставляется с приложением. Это результат исследовательского этапа v0.7.70;
текущий пользовательский режим описан в [руководстве](docs/user-guide.md).

В v0.7.71 файловый CTC-verifier использует уже закреплённую русскую
[T-one](https://github.com/voicekit-team/T-one), Apache-2.0, Copyright 2025
T-Software DC. Архив — существующий `sherpa-onnx-streaming-t-one-russian-2025-09-08`,
SHA256 `b9c907450e99a6e5049e279bf18368a17db0bdc5e63b7fa978943138debbe3ae`.
Файлы модели, tokens и LICENSE побайтно сверены с архивом и закреплены
отдельными SHA256 в research-коде. Веса не переобучались и не включались
в приложение или Git. Файловая CTC-проверка того этапа не заменяет
[приёмку текущего runtime](docs/testing.md).

## Microsoft и установщики

MSVC runtime/Windows SDK и Microsoft WebView2 Runtime имеют собственные условия.
Fono настраивает Tauri `downloadBootstrapper`; наличие MIT у Rust WebView2
bindings не переименовывает Microsoft runtime в open source. Основания:
[Visual C++ redistribution](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files)
и [WebView2 distribution](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution).
Онлайн-загрузчик использует static CRT. Разрешение конкретного developer toolchain
на распространение CRT и состав фактического NSIS/MSI нужно проверить перед
выпуском. В этом изменении установщик не пересобран и не объявлен проверенным.

## Что осталось до полной приёмки OSS-01

1. Получить от владельца WhiteUI полный MIT copyright/permission notice для 0.6.0.
2. Закрыть состав и redistribution/source obligations Sherpa native DLL, включая
   eSpeak, и подтвердить provenance именно используемого архива.
3. Закрыть относящиеся к Windows runtime пробелы `issues`, проверить source access
   для MPL-компонентов и точный набор native notices. Отдельно оставить
   build/dev/другие платформы, которые не попадают в этот выпуск.
4. Включить `LICENSE`, этот файл и применимые полные notices в каждый
   распространяемый EXE/installer/package; проверить состав готового пакета.
   При необходимости отдельно оформить Microsoft/NVIDIA условия для получателя.

Этот реестр не меняет лицензии сторонних авторов и не подменяет эту приёмку.
