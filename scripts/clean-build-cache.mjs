import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Never accept a target path from arguments, globs, environment or Cargo config.
export const CACHE_DIRECTORIES = Object.freeze([
  "src-tauri/target/debug",
  "src-tauri/target-codex-review",
  "tools/fono-setup/target/debug",
]);
export const DEFAULT_MAX_GIB = 20;
export const DEFAULT_MAX_AGE_DAYS = 14;
const GIB = 1024 ** 3;
const DAY = 24 * 60 * 60 * 1000;
const LOCK = "build/.fono-build-cache-cleanup.lock";
const BUILD_PROCESSES = [
  "cargo",
  "rustc",
  "rustdoc",
  "cl",
  "link",
  "cmake",
  "ninja",
  "msbuild",
  "fono",
  "fono-stt-cuda-worker",
  "fono-stt-vulkan-worker",
];

function missing(error) {
  return error.code === "ENOENT";
}

function key(value) {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative !== "" &&
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

// Check every ancestor: realpath alone would hide a junction into source/release.
function checkedPath(root, relative) {
  const absolute = path.resolve(root, relative);
  if (!isWithin(root, absolute))
    throw new Error(`Path outside repository: ${relative}`);
  let current = root;
  for (const part of path.relative(root, absolute).split(path.sep)) {
    current = path.join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (missing(error)) return absolute;
      throw error;
    }
    if (stat.isSymbolicLink() || key(realpathSync(current)) !== key(current)) {
      throw new Error(`Refusing symlink or junction: ${current}`);
    }
    if (current !== absolute && !stat.isDirectory()) {
      throw new Error(`Not a directory: ${current}`);
    }
  }
  return absolute;
}

function trackedFiles(root) {
  const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (key(realpathSync(topLevel)) !== key(root)) {
    throw new Error("Cleanup must run at the Git repository root.");
  }
  return execFileSync("git", ["ls-files", "--cached", "-z"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 ** 2,
  })
    .split("\0")
    .filter(Boolean)
    .map(key);
}

function scanCache(root, relative, tracked) {
  if (!CACHE_DIRECTORIES.includes(relative))
    throw new Error("Unknown cache directory.");
  const prefix = key(relative);
  if (
    tracked.some((file) => file === prefix || file.startsWith(`${prefix}/`))
  ) {
    throw new Error(`Refusing cache containing tracked files: ${relative}`);
  }
  const absolute = checkedPath(root, relative);
  const cache = {
    relative,
    absolute,
    bytes: 0,
    files: 0,
    newest: 0,
    exists: false,
  };
  if (!existsSync(absolute)) return cache;
  const stack = [absolute];
  while (stack.length) {
    const current = stack.pop();
    const stat = lstatSync(current);
    if (stat.isSymbolicLink())
      throw new Error(`Refusing symlink or junction: ${current}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(current))
        stack.push(path.join(current, name));
    } else if (stat.isFile()) {
      cache.bytes += stat.size;
      cache.files++;
      cache.newest = Math.max(cache.newest, stat.mtimeMs);
    } else {
      throw new Error(`Unexpected cache entry: ${current}`);
    }
  }
  if (!lstatSync(absolute).isDirectory())
    throw new Error(`Not a directory: ${absolute}`);
  cache.exists = true;
  return cache;
}

export function activeBuildProcesses(root) {
  if (process.platform === "win32") {
    const names = BUILD_PROCESSES.map((name) => `'${name}'`).join(",");
    const command =
      `$ErrorActionPreference='Stop'; $names=@(${names}); ` +
      "@(Get-Process | Where-Object { $names -contains $_.ProcessName } | " +
      "Select-Object ProcessName,Id,@{Name='Executable';Expression={if ($_.ProcessName -like 'fono*') {$_.Path}}}) | ConvertTo-Json -Compress";
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
      },
    ).trim();
    const values = JSON.parse(output || "[]");
    return (Array.isArray(values) ? values : [values])
      .filter(
        (item) =>
          !item.ProcessName.toLowerCase().startsWith("fono") ||
          !item.Executable ||
          CACHE_DIRECTORIES.some((relative) =>
            isWithin(path.resolve(root, relative), item.Executable),
          ),
      )
      .map((item) => `${item.ProcessName} (${item.Id})`);
  }
  const output = execFileSync("ps", ["-A", "-o", "comm="], {
    encoding: "utf8",
    timeout: 15000,
  });
  return output
    .split(/\r?\n/)
    .map((name) => path.basename(name.trim()))
    .filter((name) => BUILD_PROCESSES.includes(name.toLowerCase()));
}

function removeCache(root, relative) {
  const absolute = checkedPath(root, relative);
  if (process.platform === "win32") {
    const helper = fileURLToPath(
      new URL("./remove-build-cache.ps1", import.meta.url),
    );
    execFileSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helper,
        "-Repository",
        root,
        "-Cache",
        relative,
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } else {
    rmSync(absolute, { recursive: true, force: false });
  }
}

function acquireLock(root) {
  if (trackedFiles(root).includes(key(LOCK))) {
    throw new Error(`Refusing tracked cleanup lock: ${LOCK}`);
  }
  const directory = checkedPath(root, "build");
  mkdirSync(directory, { recursive: true });
  const lock = checkedPath(root, LOCK);
  let descriptor;
  try {
    descriptor = openSync(lock, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const owner = JSON.parse(readFileSync(lock, "utf8"));
    if (
      owner.kind !== "fono-build-cache" ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0
    ) {
      throw new Error(`Unrecognized cleanup lock: ${lock}`);
    }
    try {
      process.kill(owner.pid, 0);
    } catch (probeError) {
      if (probeError.code !== "ESRCH") throw probeError;
      // A terminated cleaner cannot hold this lock. Never remove unknown files.
      unlinkSync(lock);
      return acquireLock(root);
    }
    throw new Error(`Another cache cleanup is running (PID ${owner.pid}).`);
  }
  writeFileSync(
    descriptor,
    JSON.stringify({ kind: "fono-build-cache", pid: process.pid }),
  );
  return () => {
    closeSync(descriptor);
    unlinkSync(lock);
  };
}

export function cachePlan(
  root,
  {
    ifNeeded = false,
    maxGiB = DEFAULT_MAX_GIB,
    maxAgeDays = DEFAULT_MAX_AGE_DAYS,
    now = Date.now(),
  } = {},
) {
  if (
    !Number.isFinite(maxGiB) ||
    maxGiB <= 0 ||
    !Number.isFinite(maxAgeDays) ||
    maxAgeDays <= 0
  ) {
    throw new Error("Cache size and age limits must be positive numbers.");
  }
  root = realpathSync(root);
  const tracked = trackedFiles(root);
  // Preflight ALL targets before deleting any of them.
  const caches = CACHE_DIRECTORIES.map((relative) =>
    scanCache(root, relative, tracked),
  );
  const selected = [];
  let remaining = caches.reduce((sum, cache) => sum + cache.bytes, 0);
  for (const cache of caches
    .filter((item) => item.exists)
    .sort((a, b) => a.newest - b.newest)) {
    const expired = cache.bytes > 0 && cache.newest < now - maxAgeDays * DAY;
    if (!ifNeeded || expired || remaining > maxGiB * GIB) {
      selected.push({
        ...cache,
        reason: !ifNeeded ? "requested" : expired ? "age" : "size",
      });
      remaining -= cache.bytes;
    }
  }
  return { root, caches, selected, remainingBytes: remaining };
}

export function cleanBuildCache(
  root,
  {
    apply = false,
    ifNeeded = false,
    probeProcesses = activeBuildProcesses,
    log = console.log,
    ...policy
  } = {},
) {
  root = realpathSync(root);
  let releaseLock;
  const removed = [];
  const blocked = () => {
    const processes = probeProcesses(root);
    if (!Array.isArray(processes))
      throw new Error("Cannot verify build processes.");
    if (processes.length)
      throw new Error(`Build or Fono is running: ${processes.join(", ")}`);
  };
  try {
    if (apply) {
      blocked();
      releaseLock = acquireLock(root);
    }
    const plan = cachePlan(root, { ifNeeded, ...policy });
    if (apply && ifNeeded && !plan.selected.length) return { ...plan, removed };
    for (const cache of plan.caches) {
      log(`[cache] ${cache.relative}: ${(cache.bytes / GIB).toFixed(2)} GiB`);
    }
    for (const cache of plan.selected) {
      if (apply) {
        blocked();
        // Recheck Git and all paths immediately before each recursive removal.
        const current = scanCache(root, cache.relative, trackedFiles(root));
        if (
          !current.exists ||
          current.newest !== cache.newest ||
          current.bytes !== cache.bytes ||
          current.files !== cache.files
        ) {
          throw new Error(`Cache changed during inspection: ${cache.relative}`);
        }
        blocked();
        removeCache(root, cache.relative);
        removed.push(cache.relative);
      }
      log(
        `[cache] ${apply ? "Cleared" : "Would clear"}: ${cache.relative} (${cache.reason})`,
      );
    }
    if (!apply) {
      const command = ifNeeded ? "cache:maintain" : "cache:clean";
      log(`[cache] Preview only. Use npm run ${command} to apply.`);
    }
    return { ...plan, removed };
  } catch (error) {
    if (!ifNeeded) throw error;
    // Maintenance may defer; an unsafe/unverifiable state must never cause deletion.
    log(`[cache] Cleanup deferred: ${error.message}`);
    return { removed, deferred: error.message };
  } finally {
    if (releaseLock) releaseLock();
  }
}

export function parseArguments(args) {
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--apply") options.apply = true;
    else if (argument === "--if-needed") options.ifNeeded = true;
    else if (argument === "--max-gib" || argument === "--max-age-days") {
      const value = Number(args[++index]);
      if (!Number.isFinite(value) || value <= 0)
        throw new Error(`Invalid ${argument}.`);
      options[argument === "--max-gib" ? "maxGiB" : "maxAgeDays"] = value;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  try {
    const root = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    cleanBuildCache(root, parseArguments(process.argv.slice(2)));
  } catch (error) {
    console.error(`[cache] ${error.message}`);
    process.exitCode = 1;
  }
}
