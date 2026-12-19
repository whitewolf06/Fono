import assert from "node:assert/strict";
import { before, after, beforeEach, test } from "node:test";
import { createServer } from "vite";
let server,
  mapping,
  createContext,
  nativeSettings,
  nativeDictation,
  nativeWake,
  createNativeOverlay,
  createNativeWorkspace,
  createPendingOverlay,
  rawDefaults,
  defaults;
let calls, invoke, callbacks, listeners;

test("remote source saves and restores public preferences without requiring dormant local weights", () => {
  const local = { id:{engine:"whisper",variant:"small"}, filename:"ggml-small.bin", bytes:10, local_path:null, languages:["ru","en"], capabilities:{language_selection:true,decoding_options:true,accelerations:["cpu"]} };
  const raw = {...structuredClone(rawDefaults), stt_model:{id:local.id,local_path:"PRIVATE/ggml-small.bin"}, whisper_model_path:"PRIVATE/ggml-small.bin", acceleration:"cuda", whisper_threads:4};
  const connection = {source:"fono_server",url:"http://127.0.0.1:17833",displayName:"Kari",model:"large_turbo",caPem:"",fallback:"local",fallbackModel:"small",token:"DO_NOT_PERSIST"};
  const saved = mapping.applyPreferences(raw,{recognitionSource:connection},[local]);
  assert.equal(saved.stt_source,"fono_server");
  assert.deepEqual(saved.stt_model,raw.stt_model);
  assert.equal(saved.acceleration,"cuda");
  assert.equal(saved.whisper_threads,4);
  assert.equal(saved.remote_stt.display_name,"Kari");
  assert.deepEqual(saved.remote_stt.fallback,{local:local.id});
  assert.ok(!JSON.stringify(saved).includes("DO_NOT_PERSIST"));
  const restored = mapping.preferencesFromNative(saved,[local]);
  const publicConnection={...connection};
  delete publicConnection.token;
  assert.deepEqual(restored.recognitionSource,publicConnection);
});

test("switching back to local preserves the saved server while discarding invalid remote draft edits", () => {
  const remote = {...structuredClone(rawDefaults),stt_source:"fono_server",remote_stt:{url:"https://saved.example",display_name:"Saved",model:{engine:"whisper",variant:"large_turbo"},fallback:"ask"}};
  const draft = {...defaults.recognitionSource,source:"local",url:"not a url"};
  const saved = mapping.applyPreferences(remote,{recognitionSource:draft},[]);
  assert.equal(saved.stt_source,"local");
  assert.deepEqual(saved.remote_stt,remote.remote_stt);
  assert.deepEqual(mapping.preferencesFromNative(structuredClone(rawDefaults),[]).recognitionSource,defaults.recognitionSource);
});

test("custom installed local reserve retains its path privately and roundtrips the model identity", () => {
  const raw={...structuredClone(rawDefaults),stt_model:{id:{engine:"whisper",variant:"custom"},local_path:"PRIVATE/custom-model.bin"},whisper_model_path:"PRIVATE/custom-model.bin"};
  const value={...defaults.recognitionSource,source:"fono_server",url:"https://saved.example",model:"large_turbo",fallback:"local",fallbackModel:raw.stt_model.local_path};
  const saved=mapping.applyPreferences(raw,{recognitionSource:value},[]);
  assert.deepEqual(saved.remote_stt.fallback,{local:raw.stt_model.id});
  assert.ok(!JSON.stringify(saved.remote_stt).includes("PRIVATE"));
  assert.equal(mapping.preferencesFromNative(saved,[]).recognitionSource.fallbackModel,raw.stt_model.local_path);
});

test("browser connection demo exercises errors and stores only credential presence in memory", async () => {
  const {createMockRecognitionSource}=await server.ssrLoadModule("/src/v3/shared/infrastructure/mockRecognitionSource.ts");
  const state={preferences:structuredClone(defaults),phase:"idle"};
  const port=createMockRecognitionSource(state);
  assert.deepEqual(await port.status(),{hasToken:false});
  assert.deepEqual(await port.test({url:"https://demo.example"}),{kind:"error",error:"not_configured"});
  for(const [url,token,error] of [["https://unavailable.example","DRAFT","network"],["https://timeout.example","DRAFT","timeout"],["https://incompatible.example","DRAFT","incompatible_version"],["https://demo.example","invalid","unauthorized"]])
    assert.deepEqual(await port.test({url,token}),{kind:"error",error});
  const checked=await port.test({url:"https://demo.example",token:"DRAFT"});
  assert.equal(checked.kind,"ok");
  assert.match(checked.server.version,/demo/);
  await port.saveToken("DRAFT");
  assert.deepEqual(await port.status(),{hasToken:true});
  assert.ok(!JSON.stringify(state).includes("DRAFT"));
  state.preferences.recognitionSource.url="https://demo.example";
  assert.equal((await port.test({url:"https://demo.example"})).kind,"ok");
  assert.deepEqual(await port.test({url:"https://other.example"}),{kind:"error",error:"not_configured"});
  state.phase="listening";
  await assert.rejects(port.clearToken());
  assert.deepEqual(await port.status(),{hasToken:true});
  state.phase="idle";
  await port.clearToken();
  assert.deepEqual(await port.status(),{hasToken:false});
});

test("native connection adapter maps only whitelisted metadata and all typed failures", async () => {
  const {remoteConnectionFromNative} = await server.ssrLoadModule("/src/v3/shared/infrastructure/native/recognitionSource.ts");
  const raw = {kind:"ok",token:"DO_NOT_EXPOSE",server:{version:"0.8.35",api_version:2,state:"ready",devices:[{id:"cuda:0",name:"GPU",backend:"cuda",available:true,private:"DO_NOT_EXPOSE"}],models:[{id:{engine:"whisper",variant:"large_turbo"},label:"Whisper",installed:true,state:"ready",languages:["ru"],device:"cuda:0",private:"DO_NOT_EXPOSE"}]}};
  const result = remoteConnectionFromNative(raw);
  assert.equal(result.kind,"ok");
  assert.equal(result.server.apiVersion,2);
  assert.equal(result.server.models[0].id,"large_turbo");
  assert.ok(!JSON.stringify(result).includes("DO_NOT_EXPOSE"));
  for(const error of ["invalid_endpoint","not_configured","network","timeout","unauthorized","incompatible_version","model_not_found","invalid_response","busy","server_failed"])
    assert.deepEqual(remoteConnectionFromNative({kind:"error",error,detail:"DO_NOT_EXPOSE"}),{kind:"error",error});
  for(const value of [null,{kind:"error",error:"PRIVATE"},{...raw,server:{...raw.server,devices:[{...raw.server.devices[0],name:"bad\nname"}]}},{...raw,server:{...raw.server,models:[{...raw.server.models[0],id:{engine:"whisper",variant:"../PRIVATE"}}]}}])
    assert.deepEqual(remoteConnectionFromNative(value),{kind:"error",error:"invalid_response"});
});

test("native connection check and credential actions use separate IPC without returning the stored token", async () => {
  const {createNativeRecognitionSource} = await server.ssrLoadModule("/src/v3/shared/infrastructure/native/recognitionSource.ts");
  const sent=[];
  let serialized=0;
  const port=createNativeRecognitionSource(async(command,args)=>{
    sent.push([command,args]);
    return command==="get_remote_stt_status" ? {has_token:true,token:"DO_NOT_RETURN"} : command==="test_remote_stt_server" ? {kind:"error",error:"unauthorized"} : undefined;
  },async(action)=>{serialized++;return action();});
  assert.deepEqual(await port.status(),{hasToken:true});
  assert.deepEqual(await port.test({url:"http://192.168.1.8:17832",token:"DRAFT"}),{kind:"error",error:"invalid_endpoint"});
  assert.equal(sent.length,1,"invalid plaintext address must not invoke IPC");
  assert.deepEqual(await port.test({url:"http://127.0.0.1:17833",token:"DRAFT",model:"large_turbo"}),{kind:"error",error:"unauthorized"});
  assert.deepEqual(sent[1],["test_remote_stt_server",{request:{url:"http://127.0.0.1:17833",token:"DRAFT",model:{engine:"whisper",variant:"large_turbo"}}}]);
  await port.saveToken("DRAFT"); await port.clearToken();
  assert.equal(serialized,2);
  assert.deepEqual(sent.slice(-2),[["set_remote_stt_token",{token:"DRAFT"}],["clear_remote_stt_token",undefined]]);
  const {NativeIpcError}=await server.ssrLoadModule("/src/v3/shared/infrastructure/native/nativeErrors.ts");
  const busy=createNativeRecognitionSource(async()=>{throw new NativeIpcError({code:"busy"})});
  assert.deepEqual(await busy.test({url:"https://demo.example"}),{kind:"error",error:"busy"});
});

test("remote preferences are in-memory demo data and never enter browser persistence", async () => {
  const storage = globalThis.localStorage;
  let serialized="";
  globalThis.localStorage={setItem(_key,value){serialized=value},getItem(){return serialized}};
  try {
    const browser=await server.ssrLoadModule("/src/v3/shared/infrastructure/browser.ts");
    const value=structuredClone(defaults);
    value.recognitionSource={...value.recognitionSource,source:"fono_server",url:"https://PRIVATE_SERVER.example",caPem:"PRIVATE_CA",token:"PRIVATE_TOKEN",ssh:{host:"PRIVATE_HOST",port:22,user:"PRIVATE_USER",identityFile:"PRIVATE_KEY_PATH",serverPort:17832,hostKey:"PRIVATE_HOST_PIN"}};
    browser.persistPreferences(value);
    assert.ok(!serialized.includes("PRIVATE"));
    assert.deepEqual(browser.readPreferences().recognitionSource,defaults.recognitionSource);
  } finally { if(storage===undefined)delete globalThis.localStorage;else globalThis.localStorage=storage; }
});

test("SSH settings roundtrip only explicit public native fields and reject an untrusted host", () => {
  const ssh={host:"server.example",port:2222,user:"fono",identityFile:"C:/keys/id_ed25519",serverPort:17832,hostKey:"ssh-ed25519 "+"A".repeat(68)};
  const value={...defaults.recognitionSource,source:"fono_server",url:"http://127.0.0.1:17832",model:"large_turbo",ssh:{...ssh,privateKey:"NEVER_PERSIST",passphrase:"NEVER_PERSIST"}};
  const saved=mapping.applyPreferences(structuredClone(rawDefaults),{recognitionSource:value},[]);
  assert.deepEqual(saved.remote_stt.ssh,{host:ssh.host,port:2222,user:"fono",identity_file:ssh.identityFile,server_port:17832,host_key:ssh.hostKey});
  assert.doesNotMatch(JSON.stringify(saved),/NEVER_PERSIST/);
  assert.deepEqual(mapping.preferencesFromNative(saved,[]).recognitionSource.ssh,ssh);
  assert.throws(()=>mapping.applyPreferences(structuredClone(rawDefaults),{recognitionSource:{...value,ssh:{...ssh,hostKey:""}}},[]));
});

test("SSH native adapter validates before IPC and keeps probe, pin and file selection separate", async () => {
  const {createNativeRecognitionSource}=await server.ssrLoadModule("/src/v3/shared/infrastructure/native/recognitionSource.ts");
  const sent=[];
  const candidate={kind:"ok",host_key:"ssh-ed25519 "+"A".repeat(68),fingerprint:"SHA256:"+"A".repeat(43),private_debug:"NEVER_EXPOSE"};
  const port=createNativeRecognitionSource(async(command,args)=>{sent.push([command,args]);return command==="probe_remote_stt_ssh_host"?candidate:command==="pick_remote_stt_identity_file"?"C:/keys/id_ed25519":{kind:"error",error:"ssh_connection_failed"};});
  assert.deepEqual(await port.probeSshHost({host:"-oProxyCommand=bad",port:22}),{kind:"error",error:"ssh_invalid_configuration"});
  assert.equal(sent.length,0);
  assert.deepEqual(await port.probeSshHost({host:"server.example",port:22}),{kind:"ok",hostKey:candidate.host_key,fingerprint:candidate.fingerprint});
  assert.deepEqual(sent[0],["probe_remote_stt_ssh_host",{request:{host:"server.example",port:22}}]);
  assert.equal(await port.pickIdentityFile(),"C:/keys/id_ed25519");
  const ssh={host:"server.example",port:22,user:"fono",identityFile:"C:/keys/id_ed25519",serverPort:17832,hostKey:candidate.host_key};
  assert.deepEqual(await port.test({url:"http://127.0.0.1:17832",token:"DRAFT",ssh}),{kind:"error",error:"ssh_connection_failed"});
  assert.deepEqual(sent.at(-1),["test_remote_stt_server",{request:{url:"http://127.0.0.1:17832",token:"DRAFT",ssh:{host:ssh.host,port:22,user:ssh.user,identity_file:ssh.identityFile,server_port:17832,host_key:ssh.hostKey}}}]);
  const before=sent.length;
  assert.deepEqual(await port.test({url:"http://127.0.0.1:17832",ssh:{...ssh,hostKey:""}}),{kind:"error",error:"ssh_host_key_required"});
  assert.equal(sent.length,before);
  for(const invalid of [{...candidate,fingerprint:"server said PRIVATE"},{...candidate,host_key:"ssh-rsa AAAA"},{kind:"error",error:"PRIVATE"}]) {
    const malformed=createNativeRecognitionSource(async()=>invalid);
    assert.deepEqual(await malformed.probeSshHost({host:"server.example",port:22}),{kind:"error",error:"invalid_response"});
  }
});
test("native preference mapping exposes, saves and preserves every selected trigger", () => {
  for (const trigger of [
    "shortcut",
    "right_alt",
    "right_ctrl",
    "caps_lock",
    "x_button1",
    "x_button2",
  ]) {
    const raw = { ...rawDefaults, dictation_trigger: trigger };
    assert.equal(
      mapping.preferencesFromNative(raw, []).dictationTrigger,
      trigger,
    );
    assert.equal(
      mapping.applyPreferences(rawDefaults, { dictationTrigger: trigger }, [])
        .dictation_trigger,
      trigger,
    );
    const saved = mapping.applyPreferences(
      raw,
      { hotkeyMode: "toggle", verboseLogging: true },
      [],
    );
    assert.equal(saved.dictation_trigger, trigger);
    assert.equal(saved.hotkey_mode, "toggle");
    assert.equal(raw.hotkey_mode, rawDefaults.hotkey_mode);
  }
});
test("unrelated native saves do not impose the trigger editor syntax on legacy shortcuts", async () => {
  const state = {
    preferences: { ...defaults, hotkey: "Control+Space" },
    phase: "idle",
  };
  const saved = [];
  const port = nativeSettings({
    state,
    save: async (patch) => saved.push(patch),
  });
  await port.save({ verboseLogging: true });
  assert.deepEqual(saved, [{ verboseLogging: true }]);
});

test("quantized Whisper keeps artifact identity, readable precision and installed selection", () => {
  const models = [
    "small_q5_1",
    "small_q8_0",
    "large_turbo_q5_0",
    "large_turbo_q8_0",
  ].map((variant) => ({
    id: { engine: "whisper", variant },
    filename: variant + ".bin",
    bytes: 190085487,
    local_path: "C:/models/" + variant + ".bin",
    license: "MIT",
    license_url: "https://example.test/license",
    languages: ["ru", "en"],
    multilingual: true,
    punctuation: true,
    capabilities: {
      language_selection: true,
      decoding_options: true,
      accelerations: ["auto", "cpu", "cuda", "vulkan"],
    },
  }));
  const mapped = mapping.modelsFromNative(models);
  assert.equal(mapped[0].name, "Whisper Small · Q5_1");
  assert.equal(mapped[3].name, "Whisper Large v3 Turbo · Q8_0");
  for (const [index, model] of mapped.entries()) {
    assert.equal(model.id, models[index].id.variant);
    assert.equal(model.status, "installed");
    const settings = mapping.applyPreferences(
      rawDefaults,
      { model: model.id },
      models,
    );
    assert.deepEqual(settings.stt_model.id, models[index].id);
    assert.equal(
      mapping.preferencesFromNative(settings, models).model,
      model.id,
    );
  }
});
before(async () => {
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke: (...args) => invoke(...args),
      metadata: { currentWindow: { label: "overlay" } },
      transformCallback: (callback) => {
        const id = callbacks.size + 1;
        callbacks.set(id, callback);
        return id;
      },
    },
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event) => listeners.delete(event),
    },
  };
  server = await createServer({
    appType: "custom",
    configFile: "vite.config.ts",
    define: { __FONO_EXPERIMENTAL_LIVE__: true },
    server: { hmr: false, middlewareMode: true },
  });
  mapping = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/mapping.ts",
  );
  ({ createNativeContext: createContext } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/context.ts",
  ));
  ({ nativeSettings } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/settings.ts",
  ));
  ({ nativeDictation } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/dictation.ts",
  ));
  ({ nativeWake } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/wake.ts",
  ));
  ({ createNativeOverlay } = await server.ssrLoadModule(
    "/src/v3/features/overlay/infrastructure/nativeOverlay.ts",
  ));
  ({ createNativeWorkspace } = await server.ssrLoadModule(
    "/src/v3/app/nativeWorkspace.ts",
  ));
  ({ createPendingOverlay } = await server.ssrLoadModule(
    "/src/v3/features/overlay/infrastructure/pendingOverlay.ts",
  ));
  ({ DEFAULT_SETTINGS: rawDefaults } = await server.ssrLoadModule(
    "/src/v3/shared/infrastructure/native/ipcTypes.ts",
  ));
  ({ defaults } = await server.ssrLoadModule(
    "/src/v3/features/preferences/domain/preferences.ts",
  ));
  globalThis.document = { documentElement: { classList: { add() {} } } };
});
after(async () => {
  await server?.close();
  delete globalThis.window;
  delete globalThis.document;
});
beforeEach(() => {
  calls = [];
  callbacks = new Map();
  listeners = new Map();
  invoke = async (command, args) => {
    calls.push([command, args]);
    if (command === "plugin:event|listen") {
      listeners.set(args.event, callbacks.get(args.handler));
      return args.handler;
    }
    if (command === "get_settings") return structuredClone(rawDefaults);
    if (command === "get_stt_readiness")
      return { state: "ready", device: "cpu" };
    if (command === "get_lira_live_status")
      return { available: false, sessionId: null, phase: "off", message: "" };
    if (command === "get_recent_logs") return "";
    if (command === "get_desktop_snapshot")
      return {
        state: "idle",
        operation_id: 0,
        source: null,
        level: 0,
        last: null,
      };
    if (command === "get_pending_dictation" || command === "get_live_dictation")
      return null;
    if (command === "get_acceleration_capabilities")
      return { cuda: false, vulkan: false };
    if (command === "get_local_transcription_service_snapshot")
      return {
        enabled: false,
        address: "http://127.0.0.1:17832",
        error: null,
        history: { jobs: [] },
        queue: { jobs: [] },
      };
    if (command === "get_stt_memory_status")
      return {
        mode: "resident",
        residency: "unloaded",
        monitoring: "disabled",
        message: "",
      };
    if (command === "get_selection_capture") return null;
    if (command === "get_cuda_package_status")
      return {
        phase: "not_installed",
        operation_id: null,
        downloaded_bytes: 0,
        total_bytes: null,
        installed_revision: null,
        message: "CUDA не установлена",
      };
    if (command === "get_update_status")
      return {
        phase: "idle",
        currentVersion: "0.7.11",
        message: "",
        checksEnabled: false,
        downloadedBytes: 0,
      };
    if (
      [
        "get_dictation_history",
        "list_stt_models",
        "list_audio_devices",
      ].includes(command)
    )
      return [];
    if (command === "get_wake_word_status") return "listening";
    if (command === "is_kws_model_downloaded") return true;
    if (command === "get_wake_word_capabilities")
      return {
        backend: "sherpa_onnx",
        supports_custom_phrase: false,
        supported_phrases: ["hey fono"],
        includes_pre_roll: true,
        supported_languages: ["en"],
        available_languages: ["ru", "en"],
      };
    if (command === "get_wake_calibration_status")
      return {
        active: false,
        recording: false,
        required_samples: 5,
        accepted_samples: 0,
        rejected_samples: 0,
        phrase: "hey fono",
        latest_result: null,
        profile: null,
      };
    if (command === "get_wake_profile_validation_status")
      return {
        active: false,
        recording: false,
        completed: false,
        failed: false,
        positive_passed: 0,
        positive_required: 3,
        silence_passed: false,
        other_phrase_passed: false,
        negative_required: 2,
        latest_result: null,
      };
  };
});
function state() {
  return {
    preferences: { ...defaults },
    profiles: [],
    models: [],
    history: [],
    applications: [],
    jobs: [],
    last: {
      entry: null,
      variant: "result",
      draft: "",
      edited: false,
      undo: null,
    },
    phase: "idle",
    audioLevel: 0,
    elapsed: 0,
    error: "",
    pending: {},
    scenario: "normal",
    microphoneAvailable: false,
    aiAvailable: false,
    logs: [],
    onboardingStep: 0,
    testSignal: 0,
  };
}

test("pretranscription is opt-in, maps older settings, and preserves classic mode", () => {
  const raw = structuredClone(rawDefaults);
  delete raw.pretranscription_enabled;
  assert.equal(
    mapping.preferencesFromNative(raw, []).pretranscriptionEnabled,
    false,
  );
  const next = mapping.applyPreferences(
    raw,
    { pretranscriptionEnabled: true },
    [],
  );
  assert.equal(next.pretranscription_enabled, true);
  assert.equal(next.dictation_mode, "standard");
  assert.equal(
    mapping.preferencesFromNative(next, []).pretranscriptionEnabled,
    true,
  );
});

test("pretranscription toggle stays pending until persisted and rolls back a failed save", async () => {
  const s = state();
  const stored = structuredClone(rawDefaults);
  let release;
  const saving = new Promise((resolve) => {
    release = resolve;
  });
  invoke = async (command, args) => {
    if (command === "get_settings") return structuredClone(stored);
    if (command === "save_settings") {
      await saving;
      Object.assign(stored, args.settings);
    }
    if (["get_dictation_history", "list_audio_devices"].includes(command))
      return [];
    if (command === "get_stt_memory_status") throw new Error("not supported");
  };
  const ctx = createContext(s);
  const task = nativeSettings(ctx).toggle("pretranscriptionEnabled", true);
  assert.equal(s.pending.pretranscriptionEnabled, true);
  assert.equal(stored.pretranscription_enabled, false);
  release();
  await task;
  assert.equal(s.pending.pretranscriptionEnabled, false);
  assert.equal(stored.pretranscription_enabled, true);
  const reopened = state();
  await createContext(reopened).readSettings();
  assert.equal(reopened.preferences.pretranscriptionEnabled, true);
  invoke = async (command) => {
    if (command === "get_settings") return structuredClone(stored);
    if (command === "save_settings")
      throw new Error("controlled settings failure");
  };
  await assert.rejects(
    nativeSettings(ctx).toggle("pretranscriptionEnabled", false),
  );
  assert.equal(s.pending.pretranscriptionEnabled, false);
  assert.equal(s.preferences.pretranscriptionEnabled, true);
  assert.equal(stored.pretranscription_enabled, true);
});

test("pretranscription cannot change during capture, processing or pending decisions", async () => {
  for (const phase of [
    "listening",
    "silence",
    "transcribing",
    "processing",
    "awaiting_action",
  ]) {
    const s = state();
    s.phase = phase;
    const settings = nativeSettings(createContext(s));
    await assert.rejects(
      settings.toggle("pretranscriptionEnabled", true),
      /Сначала завершите/,
    );
    await assert.rejects(
      settings.save({ pretranscriptionEnabled: true }),
      /Сначала завершите/,
    );
    assert.equal(s.preferences.pretranscriptionEnabled, false);
  }
  assert.equal(calls.length, 0);
});

test("pretranscription events belong to the current recording and cannot revive after Stop", () => {
  const s = state();
  const native = nativeDictation(createContext(s));
  const progress = {
    operation_id: 31,
    available: true,
    phase: "waiting",
    completed_segments: 0,
    start_after_ms: 15000,
  };
  const snapshot = {
    operation_id: 31,
    source: "ui",
    state: "listening",
    level: 0,
    last: null,
    pretranscription: progress,
  };
  native.snapshot(snapshot);
  assert.equal(s.pretranscription.phase, "waiting");
  native.level({
    operation_id: 31,
    level: 0.1,
    elapsed_ms: 16000,
    pretranscription: { ...progress, phase: "recognizing" },
  });
  assert.equal(s.pretranscription.phase, "recognizing");
  native.snapshot({
    ...snapshot,
    state: "transcribing",
    pretranscription: { ...progress, phase: "inactive" },
  });
  native.level({
    operation_id: 31,
    level: 1,
    elapsed_ms: 17000,
    pretranscription: { ...progress, phase: "recognizing" },
  });
  assert.equal(s.pretranscription.phase, "inactive");
  native.snapshot({
    ...snapshot,
    operation_id: 32,
    pretranscription: { ...progress, operation_id: 32 },
  });
  native.level({
    operation_id: 31,
    level: 1,
    elapsed_ms: 18000,
    pretranscription: { ...progress, phase: "recognizing" },
  });
  assert.equal(s.pretranscription.operation_id, 32);
  assert.equal(s.pretranscription.phase, "waiting");
  native.dispose();
});

test("native workspace has no steady idle IPC and audio events are operation-scoped", async () => {
  const beforeLiveDiscovery = invoke;
  invoke = async (command, args) => {
    if (command === "get_lira_live_status") {
      calls.push([command, args]);
      return { available: true, sessionId: null, phase: "off", message: "" };
    }
    return beforeLiveDiscovery(command, args);
  };
  const workspace = createNativeWorkspace();
  try {
    await workspace.refresh();
    await flush();
    assert.equal(workspace.wakeSamples.state.live.available, true);
    assert.ok(calls.some(([command]) => command === "get_lira_live_status"));
    assert.equal(
      calls.some(([command]) =>
        [
          "start_lira_live",
          "start_wake_sample",
          "list_wake_samples",
          "wake_sample_test_available",
        ].includes(command),
      ),
      false,
    );
    const beforeIdle = calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(
      calls.length,
      beforeIdle,
      "idle update status and session timers must not invoke IPC",
    );
    const baseline = invoke;
    invoke = async (command, args) =>
      command === "get_desktop_snapshot"
        ? {
            state: "listening",
            operation_id: 42,
            source: "hotkey",
            level: 0,
            last: null,
          }
        : baseline(command, args);
    const emit = (kind, payload) =>
      listeners.get("backend-event-v1")({
        payload: { schema_version: 1, kind, payload },
      });
    emit("pipeline_state", { state: "listening" });
    await flush();
    assert.equal(workspace.state.phase, "listening");
    const beforeLevels = calls.length;
    emit("audio_level", { operation_id: 41, level: 0.12, elapsed_ms: 9000 });
    assert.equal(workspace.state.audioLevel, 0);
    emit("audio_level", { operation_id: 42, level: 0.06, elapsed_ms: 4100 });
    assert.equal(workspace.state.audioLevel, 0.48);
    assert.equal(workspace.state.elapsed, 4.1);
    assert.equal(
      calls.length,
      beforeLevels,
      "audio frames cannot trigger state getter IPC",
    );
  } finally {
    workspace.dispose();
    await flush();
  }
});

test("a delayed outcome queues one latest session read instead of losing an in-flight successor snapshot", async () => {
  const workspace = createNativeWorkspace();
  let finishSnapshot;
  try {
    await workspace.refresh();
    await flush();
    const baseline = invoke;
    let reads = 0;
    const successor = {
      state: "listening",
      operation_id: 10,
      source: "hotkey",
      level: 0,
      last: null,
    };
    const first = new Promise((resolve) => {
      finishSnapshot = resolve;
    });
    invoke = async (command, args) =>
      command === "get_desktop_snapshot"
        ? ++reads === 1
          ? first
          : successor
        : baseline(command, args);
    const emit = (kind, payload) =>
      listeners.get("backend-event-v1")({
        payload: { schema_version: 1, kind, payload },
      });
    emit("pipeline_state", { state: "listening" });
    await flush();
    assert.equal(reads, 1);
    emit("dictation_outcome", { operation_id: 9, outcome: "cancelled" });
    finishSnapshot(successor);
    for (let n = 0; n < 8; n++) await flush();
    assert.equal(
      reads,
      2,
      "one queued latest read follows the invalidated reply",
    );
    assert.equal(workspace.state.phase, "listening");
    assert.equal(workspace.state.dictationOutcome, undefined);
    emit("audio_level", { operation_id: 10, level: 0.06, elapsed_ms: 4100 });
    assert.equal(workspace.state.audioLevel, 0.48);
  } finally {
    finishSnapshot?.(null);
    workspace.dispose();
    await flush();
  }
});

test("progress timers only run for active visible downloads and resume after a failed read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const timeouts = t.mock.method(globalThis, "setTimeout");
  const intervals = t.mock.method(globalThis, "setInterval");
  const progressTimers = () =>
    [...timeouts.mock.calls, ...intervals.mock.calls].filter(
      (call) => call.arguments[1] === 2000,
    ).length;
  const original = invoke;
  const reads = { get_update_status: 0, get_cuda_package_status: 0 };
  let phase = "idle";
  invoke = async (command, args) => {
    if (!(command in reads)) return original(command, args);
    reads[command]++;
    if (phase === "fail") throw new Error("temporary");
    if (phase === "idle") return original(command, args);
    return { phase, downloadedBytes: 12, downloaded_bytes: 12 };
  };
  const workspace = createNativeWorkspace();
  const refresh = () =>
    Promise.all([workspace.updates.refresh(), workspace.cudaPackages.refresh()]);
  const tick = async () => {
    t.mock.timers.tick(2000);
    await flush();
  };
  try {
    for (let n = 0; n < 8; n++) await flush();
    assert.equal(workspace.state.scenario, "normal");
    assert.deepEqual(reads, { get_update_status: 1, get_cuda_package_status: 1 });
    assert.equal(calls.filter(([name]) => name === "get_selection_capture").length, 1);
    assert.equal(progressTimers(), 0);
    phase = "downloading";
    await refresh();
    assert.equal(progressTimers(), 2);
    phase = "fail";
    const before = { ...reads };
    await tick();
    phase = "downloading";
    await tick();
    for (const name in reads) assert.equal(reads[name], before[name] + 2);
    globalThis.document.visibilityState = "hidden";
    const hidden = { ...reads };
    await tick();
    await tick();
    assert.deepEqual(reads, hidden);
    globalThis.document.visibilityState = "visible";
    await refresh();
    phase = "idle";
    await tick();
    for (const name in reads) assert.equal(reads[name], hidden[name] + 2);
    const completed = { ...reads };
    await tick();
    assert.deepEqual(reads, completed);
    phase = "downloading";
    await refresh();
    const last = { ...reads };
    workspace.dispose();
    await tick();
    assert.deepEqual(reads, last);
  } finally {
    delete globalThis.document.visibilityState;
    workspace.dispose();
  }
});

test("hidden workspace defers backend reads and coalesces show with focus into one resync", async () => {
  const handlers = new Map();
  const document = globalThis.document;
  globalThis.document = {
    ...document,
    visibilityState: "hidden",
    addEventListener: (name, handler) => handlers.set(name, handler),
    removeEventListener: (name) => handlers.delete(name),
  };
  globalThis.window.addEventListener = (name, handler) =>
    handlers.set(name, handler);
  globalThis.window.removeEventListener = (name) => handlers.delete(name);
  const workspace = createNativeWorkspace();
  try {
    await flush();
    const reads = () =>
      calls
        .filter(([name]) => !name.startsWith("plugin:"))
        .map(([name]) => name);
    assert.deepEqual(reads(), []);
    const emit = (kind, payload) =>
      listeners.get("backend-event-v1")({
        payload: { schema_version: 1, kind, payload },
      });
    emit("history_changed", null);
    emit("service", null);
    emit("pipeline_state", { state: "listening" });
    listeners.get("pending-dictation")({ payload: null });
    listeners.get("dictation-result")({
      payload: {
        id: "hidden-session",
        text: "sample",
        audio_secs: 2,
        created_at: new Date().toISOString(),
      },
    });
    assert.equal(workspace.state.last.draft, "sample");
    await new Promise((resolve) => setTimeout(resolve, 2100));
    assert.deepEqual(reads(), []);
    globalThis.document.visibilityState = "visible";
    handlers.get("visibilitychange")();
    handlers.get("focus")();
    for (let n = 0; n < 8; n++) await flush();
    assert.equal(
      reads().filter((name) => name === "get_desktop_snapshot").length,
      1,
    );
    assert.equal(
      reads().filter((name) => name === "get_dictation_history").length,
      1,
    );
    assert.equal(workspace.state.scenario, "normal");
    assert.equal(workspace.state.last.draft, "sample");
    globalThis.document.visibilityState = "hidden";
    const before = reads().length;
    emit("history_changed", null);
    await flush();
    assert.equal(reads().length, before);
  } finally {
    workspace.dispose();
    assert.equal(handlers.size, 0);
    globalThis.document = document;
    delete globalThis.window.addEventListener;
    delete globalThis.window.removeEventListener;
    await flush();
  }
});

test("exhausted STT recovery is visible and Ready clears only its own error", async () => {
  const workspace = createNativeWorkspace();
  const exhausted =
    "Не удалось восстановить распознавание после трёх сбоев. Проверьте ускорение или выберите модель заново";
  try {
    await workspace.refresh();
    const emit = (readiness) =>
      listeners.get("backend-event-v1")({
        payload: {
          schema_version: 1,
          kind: "stt_readiness",
          payload: { readiness },
        },
      });
    const beforeEvents = calls.length;
    emit({ state: "failed", message: exhausted });
    assert.equal(workspace.state.error, exhausted);
    assert.ok(workspace.state.logs.includes(exhausted));
    emit({ state: "loading" });
    assert.equal(workspace.state.error, exhausted);
    emit({ state: "ready", device: "cuda" });
    assert.equal(workspace.state.error, "");
    emit({ state: "failed", message: exhausted });
    workspace.state.error = "Не удалось сохранить настройки";
    emit({ state: "ready", device: "cuda" });
    assert.equal(workspace.state.error, "Не удалось сохранить настройки");
    assert.equal(
      calls.length,
      beforeEvents,
      "readiness events do not pull IPC",
    );
  } finally {
    workspace.dispose();
    await flush();
  }
});

test("show reads a failure missed while hidden and Ready defeats an older Failed reply", async () => {
  const previousDocument = globalThis.document;
  const previousAdd = globalThis.window.addEventListener;
  const previousRemove = globalThis.window.removeEventListener;
  const handlers = new Map();
  globalThis.document = {
    ...previousDocument,
    visibilityState: "hidden",
    addEventListener: (name, handler) => handlers.set(name, handler),
    removeEventListener: (name) => handlers.delete(name),
  };
  globalThis.window.addEventListener = (name, handler) =>
    handlers.set(name, handler);
  globalThis.window.removeEventListener = (name) => handlers.delete(name);
  const exhausted =
    "Не удалось восстановить распознавание после трёх сбоев. Проверьте ускорение или выберите модель заново";
  const failed = { state: "failed", message: exhausted };
  let readinessReads = 0;
  let deferNext = false;
  let resolveOld;
  const oldRead = new Promise((resolve) => {
    resolveOld = resolve;
  });
  const baseline = invoke;
  invoke = async (command, args) => {
    if (command !== "get_stt_readiness") return baseline(command, args);
    calls.push([command, args]);
    readinessReads++;
    return deferNext ? oldRead : failed;
  };
  const workspace = createNativeWorkspace();
  try {
    await flush();
    const emit = (readiness) =>
      listeners.get("backend-event-v1")({
        payload: {
          schema_version: 1,
          kind: "stt_readiness",
          payload: { readiness },
        },
      });
    const beforeHiddenEvent = calls.length;
    emit(failed);
    await flush();
    assert.equal(workspace.state.error, "");
    assert.equal(calls.length, beforeHiddenEvent);
    assert.equal(readinessReads, 0);
    globalThis.document.visibilityState = "visible";
    handlers.get("visibilitychange")();
    handlers.get("focus")();
    for (let index = 0; index < 8; index++) await flush();
    assert.equal(readinessReads, 1, "show + focus reads readiness once");
    assert.equal(workspace.state.error, exhausted);
    deferNext = true;
    const refresh = workspace.refresh();
    for (let index = 0; index < 8 && readinessReads < 2; index++) await flush();
    assert.equal(readinessReads, 2);
    emit({ state: "ready", device: "cuda" });
    assert.equal(workspace.state.error, "");
    resolveOld(failed);
    await refresh;
    assert.equal(workspace.state.error, "");
    assert.equal(
      readinessReads,
      2,
      "Ready retires the read without another pull",
    );
  } finally {
    resolveOld(failed);
    workspace.dispose();
    assert.equal(handlers.size, 0);
    globalThis.document = previousDocument;
    if (previousAdd) globalThis.window.addEventListener = previousAdd;
    else delete globalThis.window.addEventListener;
    if (previousRemove) globalThis.window.removeEventListener = previousRemove;
    else delete globalThis.window.removeEventListener;
    await flush();
  }
});

test("native patches preserve unrelated settings, key flags and overlay coordinates", () => {
  const raw = structuredClone(rawDefaults);
  raw.overlay_x = -1200;
  raw.overlay_y = 70;
  raw.has_llm_api_key = true;
  raw.llm_profiles = [
    {
      id: "secure",
      api_key: null,
      has_api_key: true,
      name: "Saved",
      base_url: "http://localhost:1234/v1",
      provider: "lmstudio",
      connection: "local",
      model: "real-model",
    },
  ];
  const next = mapping.applyPreferences(
    raw,
    {
      overlayScale: 125,
      overlayOpacity: 80,
      microphone: "system",
      hotkey: "Ctrl + Alt + F9",
    },
    [],
  );
  assert.equal(next.overlay_scale, 1.25);
  assert.equal(next.overlay_opacity, 0.8);
  assert.equal(next.overlay_x, -1200);
  assert.equal(next.audio_device_id, null);
  assert.equal(next.hotkey, "Ctrl+Alt+F9");
  assert.deepEqual(next.llm_profiles, raw.llm_profiles);
  assert.equal(raw.overlay_scale, rawDefaults.overlay_scale);
});

const offlineCatalog = () => [
  {
    id: { engine: "giga_am", variant: "v3_e2e_rnnt_int8" },
    filename: "gigaam",
    local_path: "models/gigaam",
    bytes: 231898272,
    license: "MIT",
    license_url: "https://example.test/license",
    languages: ["ru"],
    multilingual: false,
    punctuation: true,
    capabilities: {
      transcription: true,
      language_selection: false,
      language_detection: false,
      initial_prompt: false,
      decoding_options: false,
      accelerations: ["auto", "cpu"],
    },
  },
  {
    id: { engine: "parakeet", variant: "tdt_0.6b_v3_int8" },
    filename: "parakeet",
    local_path: "models/parakeet",
    bytes: 670478772,
    license: "CC-BY-4.0",
    license_url: "https://creativecommons.org/licenses/by/4.0/",
    languages: ["ru", "en", "uk"],
    punctuation: true,
    capabilities: {
      language_selection: false,
      decoding_options: false,
      accelerations: ["auto", "cpu"],
    },
  },
];
test("offline selection round-trips canonical identity, CPU support and remembered Whisper options", () => {
  const raw = structuredClone(rawDefaults);
  raw.acceleration = "cuda";
  raw.language = "en";
  raw.whisper_decoding = "accurate";
  raw.whisper_threads = 4;
  const key = "giga_am:v3_e2e_rnnt_int8";
  const next = mapping.applyPreferences(raw, { model: key }, offlineCatalog());
  assert.deepEqual(next.stt_model, {
    id: offlineCatalog()[0].id,
    local_path: "models/gigaam",
  });
  assert.equal(next.whisper_model_path, null);
  assert.equal(next.language, "auto");
  assert.equal(next.acceleration, "auto");
  assert.equal(next.whisper_decoding, "accurate");
  assert.equal(next.whisper_threads, 4);
  assert.equal(
    mapping.preferencesFromNative(next, offlineCatalog()).model,
    key,
  );
  assert.throws(
    () => mapping.applyPreferences(next, { language: "en" }, offlineCatalog()),
    /не поддерживает/,
  );
  assert.throws(
    () =>
      mapping.applyPreferences(
        next,
        { acceleration: "cuda" },
        offlineCatalog(),
      ),
    /Процессор/,
  );
  const models = mapping.modelsFromNative(offlineCatalog());
  assert.equal(models[1].license, "CC-BY-4.0");
  assert.equal(models[0].languageSelection, false);
  assert.equal(models[0].punctuation, true);
  const unrelated = mapping.applyPreferences(
    next,
    { overlayOpacity: 80 },
    offlineCatalog(),
  );
  assert.deepEqual(unrelated.stt_model, next.stt_model);
});

test("an unselected runtime never selects the first available catalogue model", () => {
  const raw = structuredClone(rawDefaults);
  raw.stt_model = null;
  raw.whisper_model_path = null;
  const catalog = offlineCatalog().map((model) => ({
    ...model,
    local_path: null,
  }));
  assert.equal(mapping.preferencesFromNative(raw, catalog).model, "");
});

test("offline downloads use typed IPC and their own cancellation ID", async () => {
  const s = state();
  const key = "parakeet:tdt_0.6b_v3_int8";
  s.models = mapping.modelsFromNative(offlineCatalog());
  s.models[1].status = "available";
  const settings = nativeSettings(createContext(s));
  await settings.downloadModel(key);
  assert.ok(
    calls.some(
      ([name, args]) =>
        name === "download_stt_model" &&
        args.id.engine === "parakeet" &&
        args.id.variant === "tdt_0.6b_v3_int8",
    ),
  );
  s.models = [{ id: key, status: "downloading" }];
  await settings.removeModel(key);
  assert.ok(
    calls.some(
      ([name, args]) =>
        name === "cancel_model_download" && args.downloadId === key,
    ),
  );
});
test("native trainer consent revocation disables both trainer and cloud analysis", () => {
  const raw = structuredClone(rawDefaults);
  raw.analytics_enabled = true;
  raw.speech_trainer_enabled = true;
  raw.speech_analysis_llm.enabled = true;
  const next = mapping.applyPreferences(raw, { analyticsConsent: false }, []);
  assert.equal(next.speech_trainer_enabled, false);
  assert.equal(next.speech_analysis_llm.enabled, false);
});

test("legacy wake language follows the phrase alphabet; explicit streaming language wins", () => {
  const raw = structuredClone(rawDefaults);
  for (const backend of [
    "whisper_experimental",
    "sherpa_onnx",
    "disabled",
    "mock",
  ]) {
    raw.wake_backend = backend;
    raw.wake_word = "Привет, компьютер";
    assert.equal(
      mapping.preferencesFromNative(raw, []).wakeLanguage,
      "ru",
      backend,
    );
    raw.wake_word = "Hello, computer";
    assert.equal(
      mapping.preferencesFromNative(raw, []).wakeLanguage,
      "en",
      backend,
    );
  }
  raw.wake_backend = "sherpa_streaming_ru";
  raw.wake_word = "hello computer";
  assert.equal(mapping.preferencesFromNative(raw, []).wakeLanguage, "ru");
  raw.wake_backend = "sherpa_streaming_en";
  raw.wake_word = "привет компьютер";
  assert.equal(mapping.preferencesFromNative(raw, []).wakeLanguage, "en");
});

test("editing a legacy Russian phrase selects RU streaming and rejects mixed scripts before IPC", () => {
  const raw = structuredClone(rawDefaults);
  raw.wake_backend = "whisper_experimental";
  raw.wake_word = "Привет, компьютер";
  const next = mapping.applyPreferences(
    raw,
    { wakePhrase: "Алё, мой помощник" },
    [],
  );
  assert.equal(next.wake_backend, "sherpa_streaming_ru");
  assert.equal(next.wake_word, "Алё, мой помощник");
  assert.throws(
    () => mapping.applyPreferences(raw, { wakePhrase: "Эй, Fono" }, []),
    /кириллицу/,
  );
  assert.throws(
    () =>
      mapping.applyPreferences(
        raw,
        { wakePhrase: "пожалуйста включи запись моего голоса" },
        [],
      ),
    /от 1 до 4 слов/,
  );
  assert.equal(raw.wake_backend, "whisper_experimental");
  assert.equal(raw.wake_word, "Привет, компьютер");
});
test("unavailable native wake refuses activation before IPC; disabling remains safe", async () => {
  const s = state();
  s.preferences.wakeEnabled = false;
  const port = nativeSettings(createContext(s));
  await assert.rejects(port.toggle("wakeEnabled", true), /Временно недоступно/);
  await assert.rejects(port.save({ wakeEnabled: true }), /Временно недоступно/);
  assert.equal(calls.length, 0);
  assert.equal(s.preferences.wakeEnabled, false);
  await port.toggle("wakeEnabled", false);
  assert.equal(calls[0][0], "get_settings");
  assert.ok(!calls.some(([name]) => /wake_word|wake_calibration/.test(name)));
  assert.equal(s.pending.wakeEnabled, false);
});

test("native mapping cannot re-enable persisted wake and retains its configuration", () => {
  const raw = {
    ...structuredClone(rawDefaults),
    wake_word_enabled: true,
    wake_word: "my helper fono",
  };
  assert.equal(mapping.preferencesFromNative(raw, []).wakeEnabled, false);
  for (const patch of [{ language: "en" }, { wakeEnabled: true }]) {
    const mapped = mapping.applyPreferences(raw, patch, []);
    assert.equal(mapped.wake_word_enabled, false);
    assert.equal(mapped.wake_word, raw.wake_word);
    assert.deepEqual(
      mapped.wake_calibration_profile,
      raw.wake_calibration_profile,
    );
  }
});
test("serialized settings patches read latest settings and do not lose a preceding update", async () => {
  const raw = structuredClone(rawDefaults),
    ctx = createContext(state());
  invoke = async (name, args) => {
    if (name === "get_settings") return structuredClone(raw);
    if (name === "save_settings") {
      await new Promise((resolve) => setTimeout(resolve, 8));
      Object.assign(raw, args.settings);
    }
  };
  await Promise.all([
    ctx.saveRaw((s) => ({ ...s, language: "en" })),
    ctx.saveRaw((s) => ({ ...s, overlay_scale: 1.5 })),
  ]);
  assert.equal(raw.language, "en");
  assert.equal(raw.overlay_scale, 1.5);
});
test("last result is independent from history, and duplicate snapshots do not overwrite edits", () => {
  const s = state(),
    ctx = createContext(s),
    dictation = nativeDictation(ctx);
  s.preferences.historyEnabled = false;
  const result = {
    id: "s1",
    text: "Чистый текст.",
    original_text: "ну чистый текст",
    audio_secs: 4,
    created_at: new Date().toISOString(),
  };
  dictation.accept(result);
  dictation.port.edit("Моя правка");
  dictation.snapshot({
    last: result,
    state: "idle",
    operation_id: 1,
    level: 0,
    source: null,
  });
  assert.equal(s.last.draft, "Моя правка");
  assert.equal(s.last.entry.original, "ну чистый текст");
  assert.equal(s.history.length, 0);
  dictation.port.chooseVariant("original");
  assert.equal(s.last.draft, "ну чистый текст");
});
test("a slow improvement cannot replace a newer dictation; undo restores only the draft", async () => {
  const s = state(),
    dictation = nativeDictation(createContext(s));
  const result = {
    id: "s1",
    text: "Первый текст",
    original_text: "первый текст",
    audio_secs: 2,
    created_at: new Date().toISOString(),
  };
  dictation.accept(result);
  let resolve;
  invoke = async (name) =>
    name === "improve_text"
      ? new Promise((r) => {
          resolve = r;
        })
      : [];
  const pending = dictation.port.improve();
  dictation.accept({ ...result, id: "s2", text: "Новая диктовка" });
  resolve("Старый улучшенный текст");
  await assert.rejects(pending, /Черновик изменился/);
  assert.equal(s.last.draft, "Новая диктовка");
  invoke = async (name) => (name === "improve_text" ? "Улучшенный текст" : []);
  await dictation.port.improve();
  dictation.port.undoImprove();
  assert.equal(s.last.draft, "Новая диктовка");
  assert.equal(s.last.entry.text, "Новая диктовка");
});

test("native idle operation zero completes ordinary dictation and ignores old results", () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  const result = {
    id: "ordinary-1",
    text: "Первый текст",
    original_text: "Первый текст",
    audio_secs: 2,
    created_at: new Date().toISOString(),
  };
  const snapshot = {
    state: "listening",
    level: 0.1,
    last: null,
    operation_id: 1,
    source: "ui",
  };
  d.snapshot(snapshot);
  assert.equal(s.phase, "listening");
  d.accept(result);
  d.snapshot({
    ...snapshot,
    state: "idle",
    operation_id: 0,
    last: result,
    source: null,
  });
  assert.equal(s.phase, "done");
  d.snapshot({ ...snapshot, operation_id: 2 });
  d.accept({ ...result, id: "ordinary-2", text: "Новый текст" });
  d.snapshot({ ...snapshot, state: "idle", operation_id: 0, last: result });
  assert.equal(s.phase, "done");
  assert.equal(s.last.draft, "Новый текст");
});

test("final processed payload updates the same result id without replacing manual edits", () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  const original = {
    id: "ordinary",
    text: "ну текст",
    original_text: "ну текст",
    audio_secs: 2,
    created_at: new Date().toISOString(),
  };
  d.accept(original);
  d.accept({ ...original, text: "Текст." });
  d.accept(original);
  assert.equal(s.last.draft, "Текст.");
  assert.equal(s.last.entry.original, "ну текст");
  d.port.edit("Ручная правка");
  d.accept({ ...original, text: "Обработанный текст." });
  assert.equal(s.last.entry.text, "Обработанный текст.");
  assert.equal(s.last.draft, "Ручная правка");
});
test("wake confirms its auto-stop; overlay Stop finishes both hold and toggle hotkeys", async () => {
  const s = state(),
    dictation = nativeDictation(createContext(s));
  s.recordingSource = "wake_word";
  await dictation.port.finish();
  assert.equal(calls.at(-1)[0], "confirm_dictation");
  s.recordingSource = "hotkey";
  for (const mode of ["hold", "toggle"]) {
    s.preferences.hotkeyMode = mode;
    await dictation.port.finish();
    assert.equal(calls.at(-1)[0], "stop_dictation");
  }
  s.recordingSource = "ui";
  await dictation.port.finish();
  assert.equal(calls.at(-1)[0], "stop_dictation");
});

function pendingDictation(sessionId, patch = {}) {
  return {
    sessionId,
    phase: "awaiting_action",
    originalText: "Публичный пример текста",
    resultText: null,
    createdAt: "2026-10-04T12:00:00Z",
    preset: "clean",
    targetLanguage: null,
    processingEnabled: true,
    source: "hotkey",
    error: null,
    insertionBlocked: false,
    ...patch,
  };
}
function pendingState() {
  return { pending: null, phase: "idle", source: null, level: 0, error: "" };
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

test("overlay hydration and poll replies cannot erase newer pending events", () => {
  const s = pendingState(),
    controller = createPendingOverlay(s, () => false);
  const hydration = controller.stamp();
  controller.apply(pendingDictation(1));
  controller.apply(null, hydration);
  assert.equal(s.pending.sessionId, 1);
  const poll = controller.stamp();
  controller.apply(pendingDictation(2));
  controller.apply(pendingDictation(1), poll);
  controller.apply(null, poll);
  assert.equal(s.pending.sessionId, 2);
  assert.equal(s.phase, "awaiting_action");
  controller.apply(null);
  controller.apply(pendingDictation(2));
  controller.apply(pendingDictation(1));
  assert.equal(
    s.pending,
    null,
    "retired pending cannot resurrect after completion",
  );
});

test("overlay ignores a delayed action error or reply for an older session", async () => {
  const s = pendingState(),
    controller = createPendingOverlay(s, () => false);
  controller.apply(pendingDictation(1));
  let reject;
  invoke = async () =>
    new Promise((_, r) => {
      reject = r;
    });
  const first = controller.resolve({
    sessionId: 1,
    action: "process_and_insert",
    preset: "formal",
    targetLanguage: "en",
  });
  assert.equal(s.phase, "processing");
  controller.apply(null);
  controller.apply(pendingDictation(2));
  reject("Поздняя ошибка предыдущего текста");
  await first;
  assert.equal(s.pending.sessionId, 2);
  assert.equal(s.error, "");
  let resolve;
  invoke = async () =>
    new Promise((r) => {
      resolve = r;
    });
  const second = controller.resolve({ sessionId: 2, action: "insert_raw" });
  controller.apply(null);
  controller.apply(pendingDictation(3));
  resolve(null);
  await second;
  assert.equal(s.pending.sessionId, 3);
});

test("overlay pending errors retain text, duplicate actions are fenced, cancel blocks late work", async () => {
  const s = pendingState(),
    controller = createPendingOverlay(s, () => false);
  controller.apply(pendingDictation(7));
  invoke = async (name, args) => {
    calls.push([name, args]);
    if (name === "resolve_pending_dictation") throw "Соединение недоступно";
  };
  await controller.resolve({ sessionId: 7, action: "process_and_insert" });
  assert.equal(s.pending.originalText, "Публичный пример текста");
  assert.equal(s.phase, "awaiting_action");
  assert.equal(s.error, "Соединение недоступно");
  controller.apply(pendingDictation(7), controller.stamp());
  assert.equal(
    s.error,
    "Соединение недоступно",
    "polling keeps an actionable IPC error visible",
  );
  let finish;
  invoke = async (name, args) => {
    calls.push([name, args]);
    if (args.request.action !== "cancel")
      return new Promise((r) => {
        finish = r;
      });
  };
  const processing = controller.resolve({
    sessionId: 7,
    action: "process_and_insert",
  });
  controller.apply(pendingDictation(7), controller.stamp());
  assert.equal(
    s.phase,
    "processing",
    "a lagging poll cannot re-enable processing controls",
  );
  const before = calls.length;
  await controller.resolve({ sessionId: 7, action: "insert_raw" });
  assert.equal(calls.length, before);
  await controller.resolve({ sessionId: 7, action: "cancel" });
  finish(null);
  await processing;
  assert.equal(s.pending, null);
  assert.equal(s.phase, "cancelled");
  controller.apply(pendingDictation(7));
  assert.equal(s.pending, null);
});

test("native overlay hydrates pending, wires IPC actions/copy, and rejects late initial null", async () => {
  const originalInvoke = invoke;
  let completeHydration;
  invoke = async (name, args) => {
    if (name === "get_pending_dictation")
      return new Promise((r) => {
        completeHydration = r;
      });
    return originalInvoke(name, args);
  };
  const overlay = createNativeOverlay();
  try {
    await flush();
    listeners.get("pending-dictation")({
      payload: pendingDictation(11, { resultText: "Обработанный результат" }),
    });
    completeHydration(null);
    await flush();
    assert.equal(overlay.state.pending.sessionId, 11);
    assert.equal(overlay.state.phase, "awaiting_action");
    invoke = originalInvoke;
    await overlay.copy("Обработанный результат");
    assert.deepEqual(
      calls.find(([name]) => name === "copy_dictation_text"),
      ["copy_dictation_text", { text: "Обработанный результат", sessionId: 11 }],
    );
    assert.deepEqual(
      calls.find(([name]) => name === "resolve_pending_dictation"),
      [
        "resolve_pending_dictation",
        { request: { sessionId: 11, action: "complete" } },
      ],
    );
    assert.ok(
      calls.findIndex(([name]) => name === "copy_dictation_text") <
        calls.findIndex(([name]) => name === "resolve_pending_dictation"),
      "the result closes only after clipboard success",
    );
    const completedActions = calls.filter(
      ([name]) => name === "resolve_pending_dictation",
    ).length;
    await overlay.resolve({ sessionId: 11, action: "insert_raw" });
    assert.equal(
      calls.filter(([name]) => name === "resolve_pending_dictation").length,
      completedActions,
      "late old insertion cannot reinsert the copied result",
    );
    assert.ok(
      calls.some(
        ([name, args]) =>
          name === "resolve_pending_dictation" && args.request.sessionId === 11,
      ),
    );
    assert.equal(overlay.state.pending, null);
    assert.equal(overlay.state.phase, "done");
    const dictationActions = () =>
      calls.filter(([name]) =>
        [
          "finish_overlay_dictation",
          "stop_dictation",
          "confirm_dictation",
          "cancel_dictation",
        ].includes(name),
      );
    const actionsBeforeTerminalFinish = dictationActions().length;
    await overlay.finish();
    assert.equal(
      dictationActions().length,
      actionsBeforeTerminalFinish,
      "completed pending text cannot stop an absent recording",
    );
    await overlay.cancel();
    assert.ok(calls.some(([name]) => name === "dismiss_dictation_overlay"));

    for (const [index, mode] of ["hold", "toggle"].entries()) {
      const sessionId = 12 + index;
      Object.assign(overlay.state, {
        phase: "listening",
        sessionId,
        source: "hotkey",
      });
      overlay.state.preferences.hotkeyMode = mode;
      const actionsBeforeStop = dictationActions().length;
      await overlay.finish();
      assert.deepEqual(dictationActions().slice(actionsBeforeStop), [
        ["finish_overlay_dictation", { sessionId }],
      ]);
    }

    Object.assign(overlay.state, {
      phase: "idle",
      sessionId: null,
      preview: {
        overlay_scale: 1,
        overlay_opacity: 1,
        overlay_mini_mode: false,
      },
    });
    const dismisses = () =>
      calls.filter(([name]) => name === "dismiss_dictation_overlay").length;
    const dismissesBeforePreview = dismisses();
    const actionsBeforePreview = dictationActions().length;
    await overlay.finish();
    await overlay.cancel();
    assert.equal(dismisses(), dismissesBeforePreview + 2);
    assert.equal(dictationActions().length, actionsBeforePreview);
  } finally {
    overlay.dispose();
    await flush();
  }
});
test("model deletion cannot cancel a similarly named download", async () => {
  const s = state();
  s.models = [{ id: "large_v3_turbo", status: "downloading" }];
  await nativeSettings(createContext(s)).removeModel("large_v3_turbo");
  assert.deepEqual(calls[0], [
    "cancel_model_download",
    { downloadId: "whisper:large_v3_turbo" },
  ]);
});

function liveSnapshot(session = "1", revision = 1, patch = {}) {
  return {
    session_id: session,
    revision,
    committed_text: "Да, да, оставим повторы.",
    draft_text: "Следующая мысль",
    pending_text: "Да, да, оставим повторы.",
    insertion_state: "paused_focus",
    lag_ms: 2400,
    phase: "listening",
    source: "hotkey",
    elapsed_ms: 6000,
    audio_level: 0.5,
    ...patch,
  };
}

test("live snapshots preserve repetitions, reject stale revisions and retired sessions", () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  s.preferences.dictationMode = "live";
  d.live(liveSnapshot("1", 2));
  d.live(liveSnapshot("1", 1, { committed_text: "Старый текст" }));
  assert.equal(s.live.committedText, "Да, да, оставим повторы.");
  assert.equal(s.live.insertionState, "paused_focus");
  assert.equal(s.phase, "listening");
  d.live(liveSnapshot("2", 1, { committed_text: "Новая запись" }));
  d.live(
    liveSnapshot("1", 10, {
      phase: "done",
      committed_text: "Поздний результат",
    }),
  );
  assert.equal(s.live.committedText, "Новая запись");
  assert.ok(!calls.some(([name]) => /inject|improve_text/.test(name)));
});

test("live hotkey finishes explicitly; editing and AI cannot run during capture", async () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  s.preferences.dictationMode = "live";
  d.live(liveSnapshot());
  assert.throws(() => d.port.edit("Изменение"), /завершите/);
  await assert.rejects(d.port.improve(), /завершите/);
  await d.port.finish();
  assert.equal(calls.at(-1)[0], "stop_dictation");
  await d.port.resumeInsertion();
  assert.equal(calls.at(-1)[0], "resume_live_insertion");
  d.live(liveSnapshot("1", 2, { phase: "done" }));
  await assert.rejects(d.port.improve(), /ИИ отключена/);
  assert.ok(!calls.some(([name]) => name === "improve_text"));
});

test("an old desktop snapshot cannot reset live phase or elapsed time", () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  s.preferences.dictationMode = "live";
  d.live(liveSnapshot("2", 3));
  d.snapshot({
    state: "idle",
    level: 0,
    last: null,
    operation_id: 1,
    source: null,
  });
  assert.equal(s.phase, "listening");
  assert.equal(s.elapsed, 6);
  assert.equal(s.recordingSource, "hotkey");
  d.live(liveSnapshot("2", 3, { elapsed_ms: 6800, audio_level: 0.7 }));
  assert.equal(s.elapsed, 6.8);
  assert.equal(s.audioLevel, 0.7);
});

test("uncertain native insertion is never retried automatically", async () => {
  const s = state(),
    d = nativeDictation(createContext(s));
  s.preferences.dictationMode = "live";
  d.live(liveSnapshot("1", 1, { insertion_state: "failed" }));
  await assert.rejects(d.port.resumeInsertion(), /вручную/);
  assert.ok(!calls.some(([name]) => name === "resume_live_insertion"));
});

test("legacy and submitted live mode normalize to classic without changing saved AI preferences", () => {
  const raw = structuredClone(rawDefaults);
  raw.dictation_mode = "live";
  raw.ai_mode = "format";
  assert.equal(
    mapping.preferencesFromNative(raw, []).dictationMode,
    "standard",
  );
  assert.equal(
    mapping.applyPreferences(raw, { overlayScale: 120 }, []).dictation_mode,
    "standard",
  );
  const next = mapping.applyPreferences(
    raw,
    { dictationMode: "live", wakeLanguage: "ru", wakePhrase: "привет фоно" },
    [],
  );
  assert.equal(next.dictation_mode, "standard");
  assert.equal(next.wake_backend, "sherpa_streaming_ru");
  assert.equal(next.wake_word, "привет фоно");
  assert.equal(next.ai_mode, raw.ai_mode);
  const mapped = mapping.preferencesFromNative(next, []);
  assert.equal(mapped.wakeLanguage, "ru");
  assert.equal(mapped.dictationMode, "standard");
});

test("excluded native wake performs no discovery or capture IPC", async () => {
  const s = state(),
    port = nativeWake(createContext(s));
  await port.load();
  assert.equal(s.wakeSetup, undefined);
  assert.equal(s.wakeCapabilities, undefined);
  assert.equal(calls.length, 0);
  for (const action of [
    () => port.test(),
    () => port.download(),
    () => port.begin(),
    () => port.record(),
    () => port.beginValidation(),
    () => port.validate("silence"),
  ])
    await assert.rejects(action(), /Временно недоступно/);
  assert.equal(calls.length, 0);
});

test("GPU residency defaults for legacy settings and round-trips without changing acceleration", () => {
  const raw = structuredClone(rawDefaults);
  delete raw.gpu_model_residency;
  raw.acceleration = "vulkan";
  assert.equal(
    mapping.preferencesFromNative(raw, []).gpuModelResidency,
    "resident",
  );
  const next = mapping.applyPreferences(
    raw,
    { gpuModelResidency: "adaptive" },
    [],
  );
  assert.equal(next.gpu_model_residency, "adaptive");
  assert.equal(next.acceleration, "vulkan");
  assert.equal(
    mapping.preferencesFromNative(next, []).gpuModelResidency,
    "adaptive",
  );
});

test("GPU monitor uses native status and does not invent usage for unsupported hardware", async () => {
  const s = state();
  const snapshot = {
    mode: "adaptive",
    residency: "resident",
    monitoring: "unsupported",
    message: "Несколько видеокарт: мониторинг недоступен",
  };
  invoke = async (command) => {
    assert.equal(command, "get_stt_memory_status");
    return snapshot;
  };
  await createContext(s).readGpuMemory();
  assert.deepEqual(s.gpuMemory, snapshot);
  assert.equal(s.gpuMemory.usedBytes, undefined);
});

test("GPU residency cannot change during dictation or pending result resolution", async () => {
  for (const phase of [
    "listening",
    "transcribing",
    "processing",
    "awaiting_action",
  ]) {
    const s = state();
    s.phase = phase;
    await assert.rejects(
      nativeSettings(createContext(s)).save({ gpuModelResidency: "adaptive" }),
      /Сначала завершите/,
    );
  }
  assert.equal(calls.length, 0);
});

test("GPU diagnostic failure never turns a committed settings save into an error", async () => {
  const s = state();
  const stored = structuredClone(rawDefaults);
  s.gpuMemory = { monitoring: "monitoring", usedBytes: 1, totalBytes: 2 };
  invoke = async (command, args) => {
    if (command === "get_settings") return stored;
    if (command === "save_settings") Object.assign(stored, args.settings);
    if (["list_audio_devices", "get_dictation_history"].includes(command))
      return [];
    if (command === "get_stt_memory_status")
      throw new Error("unavailable GPU counter");
  };
  await nativeSettings(createContext(s)).save({
    gpuModelResidency: "adaptive",
  });
  assert.equal(stored.gpu_model_residency, "adaptive");
  assert.equal(s.preferences.gpuModelResidency, "adaptive");
  assert.equal(s.gpuMemory, undefined);
  assert.match(s.gpuMemoryError, /Не удалось получить/);
  assert.equal(s.error, "");
});
