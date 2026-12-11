import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  CACHE_DIRECTORIES,
  cleanBuildCache,
  parseArguments,
} from "./clean-build-cache.mjs";

const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
const now = Date.now();
const options = { probeProcesses: () => [], log: () => {} };
const protectedPaths = [
  "src/v3/App.vue",
  "src-tauri/src/main.rs",
  "src-tauri/target/release/fono.exe",
  "src-tauri/target/release/bundle/nsis/Fono_current_x64-setup.exe",
  "src-tauri/resources/stt-workers/worker.exe",
  "build/update-artifacts-current/Fono_current_x64-setup.exe",
  "build/online-installer/FonoSetup.exe",
  "tools/fono-setup/target/x86_64-pc-windows-msvc/release/fono-setup.exe",
  "node_modules/keep.txt",
  "src-tauri/target-unregistered/debug/keep.txt",
];

function file(root, relative, content = "cache", age = 0) {
  const absolute = path.join(root, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  const time = new Date(now - age * DAY);
  utimesSync(absolute, time, time);
  return absolute;
}

function fixture(run) {
  const root = mkdtempSync(path.join(tmpdir(), "fono cache test-"));
  try {
    execFileSync("git", ["init", "--quiet", root]);
    for (const relative of protectedPaths)
      file(root, relative, `preserve: ${relative}`);
    run(root);
    for (const relative of protectedPaths) {
      assert.equal(
        readFileSync(path.join(root, relative), "utf8"),
        `preserve: ${relative}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("preview never removes caches or creates a cleanup lock", () => {
  fixture((root) => {
    for (const directory of CACHE_DIRECTORIES)
      file(root, `${directory}/artifact.bin`);
    const result = cleanBuildCache(root, options);
    assert.equal(result.selected.length, 3);
    assert.deepEqual(result.removed, []);
    for (const directory of CACHE_DIRECTORIES)
      assert.ok(existsSync(path.join(root, directory)));
    assert.ok(
      !existsSync(path.join(root, "build/.fono-build-cache-cleanup.lock")),
    );
  });
});

test("explicit cleanup removes only allowlisted caches and preserves releases and sources", () => {
  fixture((root) => {
    for (const directory of CACHE_DIRECTORIES)
      file(root, `${directory}/artifact.bin`);
    const result = cleanBuildCache(root, { ...options, apply: true });
    assert.equal(result.removed.length, 3);
    for (const directory of CACHE_DIRECTORIES)
      assert.ok(!existsSync(path.join(root, directory, "artifact.bin")));
    assert.ok(
      !existsSync(path.join(root, "build/.fono-build-cache-cleanup.lock")),
    );
  });
});

test("removing a hardlink in a cache preserves release file bytes", () => {
  fixture((root) => {
    const target = path.join(root, CACHE_DIRECTORIES[0]);
    mkdirSync(target, { recursive: true });
    linkSync(
      path.join(root, protectedPaths[2]),
      path.join(target, "fono-copy.exe"),
    );
    cleanBuildCache(root, { ...options, apply: true });
    assert.ok(!existsSync(path.join(target, "fono-copy.exe")));
  });
});

test("maintenance retains fresh caches below the combined budget", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`, "12345", 1);
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
      now,
    });
    assert.deepEqual(result.removed, []);
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
    );
  });
});

test("combined size budget evicts the oldest whole cache first", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/old.bin`, "12345678", 2);
    file(root, `${CACHE_DIRECTORIES[1]}/new.bin`, "1234567", 1);
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
      maxGiB: 10 / GIB,
      now,
    });
    assert.deepEqual(result.removed, [CACHE_DIRECTORIES[0]]);
    assert.equal(result.remainingBytes, 7);
    assert.ok(existsSync(path.join(root, CACHE_DIRECTORIES[1], "new.bin")));
  });
});

test("age policy uses the newest file in the whole cache", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/old.bin`, "old", 30);
    file(root, `${CACHE_DIRECTORIES[0]}/deps/fresh.bin`, "new", 1);
    file(root, `${CACHE_DIRECTORIES[1]}/old.bin`, "old", 15);
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
      now,
    });
    assert.deepEqual(result.removed, [CACHE_DIRECTORIES[1]]);
    assert.ok(existsSync(path.join(root, CACHE_DIRECTORIES[0], "old.bin")));
  });
});

test("a missing cache is never created by maintenance", () => {
  fixture((root) => {
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
    });
    assert.deepEqual(result.removed, []);
    for (const directory of CACHE_DIRECTORIES)
      assert.ok(!existsSync(path.join(root, directory)));
  });
});

test("a tracked file in any cache aborts the entire cleanup before deletion", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/ordinary.bin`);
    const source = `${CACHE_DIRECTORIES[2]}/valuable.rs`;
    file(root, source, "tracked source");
    execFileSync("git", ["add", "--", source], { cwd: root });
    assert.throws(
      () => cleanBuildCache(root, { ...options, apply: true }),
      /tracked files/,
    );
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "ordinary.bin")),
    );
    assert.equal(
      readFileSync(path.join(root, source), "utf8"),
      "tracked source",
    );
  });
});

test("a cache junction into a release is rejected", () => {
  fixture((root) => {
    const target = path.join(root, CACHE_DIRECTORIES[0]);
    symlinkSync(
      path.join(root, "src-tauri/target/release"),
      target,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.throws(
      () => cleanBuildCache(root, { ...options, apply: true }),
      /symlink or junction/,
    );
  });
});

test("a junction in a cache ancestor is rejected", () => {
  fixture((root) => {
    const ancestor = path.join(root, "tools/fono-setup/target");
    const preserved = path.join(root, "tools/fono-setup/target-preserved");
    const valuable = file(
      root,
      "source-alias/debug/keep.rs",
      "valuable source",
    );
    renameSync(ancestor, preserved);
    symlinkSync(
      path.join(root, "source-alias"),
      ancestor,
      process.platform === "win32" ? "junction" : "dir",
    );
    try {
      assert.throws(
        () => cleanBuildCache(root, { ...options, apply: true }),
        /symlink or junction/,
      );
      assert.equal(readFileSync(valuable, "utf8"), "valuable source");
    } finally {
      unlinkSync(ancestor);
      renameSync(preserved, ancestor);
    }
  });
});

test("nested junctions reject all targets before any cache is removed", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/ordinary.bin`);
    const nested = path.join(root, CACHE_DIRECTORIES[2], "nested");
    mkdirSync(path.dirname(nested), { recursive: true });
    symlinkSync(
      path.join(root, "src"),
      nested,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.throws(
      () => cleanBuildCache(root, { ...options, apply: true }),
      /symlink or junction/,
    );
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "ordinary.bin")),
    );
  });
});

test("active builds stop explicit cleanup and defer automatic maintenance", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`);
    const busy = {
      ...options,
      apply: true,
      probeProcesses: () => ["cargo (123)"],
    };
    assert.throws(() => cleanBuildCache(root, busy), /is running/);
    const result = cleanBuildCache(root, { ...busy, ifNeeded: true });
    assert.match(result.deferred, /is running/);
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
    );
  });
});

test("failed process inspection cannot authorize deletion", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`);
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
      probeProcesses: () => {
        throw new Error("process inspection unavailable");
      },
    });
    assert.match(result.deferred, /unavailable/);
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
    );
  });
});

test("a build starting during preflight stops deletion", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`);
    let probes = 0;
    assert.throws(
      () =>
        cleanBuildCache(root, {
          ...options,
          apply: true,
          probeProcesses: () => (++probes >= 3 ? ["rustc (123)"] : []),
        }),
      /is running/,
    );
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
    );
  });
});

test("tracked files are checked again immediately before deletion", () => {
  fixture((root) => {
    const name = `${CACHE_DIRECTORIES[0]}/artifact.bin`;
    file(root, name);
    let probes = 0;
    assert.throws(
      () =>
        cleanBuildCache(root, {
          ...options,
          apply: true,
          probeProcesses: () => {
            if (++probes === 2)
              execFileSync("git", ["add", "--", name], { cwd: root });
            return [];
          },
        }),
      /tracked files/,
    );
    assert.ok(existsSync(path.join(root, name)));
  });
});

test("maintenance defers if an expired cache was refreshed during inspection", () => {
  fixture((root) => {
    const name = `${CACHE_DIRECTORIES[0]}/artifact.bin`;
    file(root, name, "old", 30);
    let probes = 0;
    const result = cleanBuildCache(root, {
      ...options,
      apply: true,
      ifNeeded: true,
      now,
      probeProcesses: () => {
        if (++probes === 2) file(root, name, "new");
        return [];
      },
    });
    assert.match(result.deferred, /changed during inspection/);
    assert.deepEqual(result.removed, []);
    assert.equal(readFileSync(path.join(root, name), "utf8"), "new");
  });
});

test("a tracked cleanup lock is never replaced or removed", () => {
  fixture((root) => {
    const lock = "build/.fono-build-cache-cleanup.lock";
    const saved = file(root, lock, "keep");
    execFileSync("git", ["add", "-f", "--", lock], { cwd: root });
    assert.throws(
      () => cleanBuildCache(root, { ...options, apply: true }),
      /tracked cleanup lock/,
    );
    assert.equal(readFileSync(saved, "utf8"), "keep");
  });
});

test("concurrent cleanup lock is respected", () => {
  fixture((root) => {
    file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`);
    file(
      root,
      "build/.fono-build-cache-cleanup.lock",
      JSON.stringify({ kind: "fono-build-cache", pid: process.pid }),
    );
    assert.throws(
      () => cleanBuildCache(root, { ...options, apply: true }),
      /Another cache cleanup/,
    );
    assert.ok(
      existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
    );
  });
});

for (const lock of [
  ".cargo-lock",
  ".cargo-build-lock",
  ".cargo-artifact-lock",
]) {
  test(
    `Windows ${lock} prevents deletion even after process preflight`,
    {
      skip: process.platform !== "win32",
    },
    () => {
      fixture((root) => {
        file(root, `${CACHE_DIRECTORIES[0]}/artifact.bin`);
        file(root, `${CACHE_DIRECTORIES[0]}/${lock}`, "");
        const module = new URL("./clean-build-cache.mjs", import.meta.url).href;
        const probe = `import assert from 'node:assert/strict'; import {cleanBuildCache} from ${JSON.stringify(module)};
      assert.throws(() => cleanBuildCache(process.env.FONO_CACHE_FIXTURE, {
        apply: true, probeProcesses: () => [], log: () => {}
      }), /cargo.*lock|another process|используется/i);`;
        const command =
          "$ErrorActionPreference='Stop'; " +
          `$lock=Join-Path $env:FONO_CACHE_FIXTURE 'src-tauri/target/debug/${lock}'; ` +
          "$handle=[IO.File]::Open($lock,'Open','ReadWrite','None'); " +
          "try { & $env:FONO_TEST_NODE --input-type=module -e $env:FONO_CACHE_PROBE; exit $LASTEXITCODE } " +
          "finally { $handle.Dispose() }";
        execFileSync(
          "pwsh",
          ["-NoProfile", "-NonInteractive", "-Command", command],
          {
            env: {
              ...process.env,
              FONO_CACHE_FIXTURE: root,
              FONO_TEST_NODE: process.execPath,
              FONO_CACHE_PROBE: probe,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        assert.ok(
          existsSync(path.join(root, CACHE_DIRECTORIES[0], "artifact.bin")),
        );
      });
    },
  );
}

test(
  "native test failure exit code survives post-test cache maintenance",
  {
    skip: process.platform !== "win32",
  },
  () => {
    fixture((root) => {
      mkdirSync(path.join(root, "scripts"));
      mkdirSync(path.join(root, "runtime"));
      for (const name of [
        "test-native.ps1",
        "clean-build-cache.mjs",
        "remove-build-cache.ps1",
      ]) {
        copyFileSync(
          fileURLToPath(new URL(`./${name}`, import.meta.url)),
          path.join(root, "scripts", name),
        );
      }
      const command =
        "$ErrorActionPreference='Stop'; function cargo { " +
        "if ($args[0] -eq 'metadata') { @{target_directory=(Join-Path $env:FONO_CACHE_FIXTURE 'src-tauri/target')} | ConvertTo-Json -Compress; $global:LASTEXITCODE=0 } " +
        "else { $global:LASTEXITCODE=37 } }; " +
        "& (Join-Path $env:FONO_CACHE_FIXTURE 'scripts/test-native.ps1') -RuntimeDirectory (Join-Path $env:FONO_CACHE_FIXTURE 'runtime'); exit $LASTEXITCODE";
      const result = spawnSync(
        "pwsh",
        ["-NoProfile", "-NonInteractive", "-Command", command],
        {
          env: {
            ...process.env,
            FONO_CACHE_FIXTURE: root,
            SHERPA_ONNX_LIB_DIR: "",
          },
          encoding: "utf8",
        },
      );
      assert.equal(result.status, 37, result.stdout + result.stderr);
    });
  },
);

test("npm desktop and Tauri commands invoke maintenance before and after the command", () => {
  fixture((root) => {
    const original = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    const scripts = {};
    for (const name of [
      "pretauri",
      "posttauri",
      "predev:desktop:v3",
      "postdev:desktop:v3",
    ]) {
      scripts[name] = original.scripts[name];
    }
    scripts["cache:maintain"] = "node record-cache.mjs";
    scripts.tauri = scripts["dev:desktop:v3"] = "node record-native.mjs";
    file(root, "package.json", JSON.stringify({ private: true, scripts }));
    for (const name of ["cache", "native"]) {
      file(
        root,
        `record-${name}.mjs`,
        `import {appendFileSync} from 'node:fs'; appendFileSync('build/order.log', '${name}\\n');`,
      );
    }
    const npmCli =
      process.env.npm_execpath ||
      path.join(
        path.dirname(process.execPath),
        "node_modules/npm/bin/npm-cli.js",
      );
    for (const command of ["tauri", "dev:desktop:v3"]) {
      execFileSync(process.execPath, [npmCli, "run", command], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    assert.equal(
      readFileSync(path.join(root, "build/order.log"), "utf8"),
      "cache\nnative\ncache\ncache\nnative\ncache\n",
    );
  });
});

test("invalid flags, root overrides and invalid budgets are rejected", () => {
  for (const args of [
    ["--root", "/"],
    ["--target", "src"],
    ["--apply", "../src"],
    ["--max-gib", "0"],
    ["--max-gib", "NaN"],
    ["--max-age-days", "-1"],
    ["--max-age-days"],
  ])
    assert.throws(() => parseArguments(args));
  assert.deepEqual(
    parseArguments(["--apply", "--if-needed", "--max-gib", "12"]),
    { apply: true, ifNeeded: true, maxGiB: 12 },
  );
});
