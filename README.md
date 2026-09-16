# SWAT TAF Test Runner

A small VS Code extension that lets you **run and debug Ericsson SWAT TAF tests
(`Ml66_*Test` etc.) directly from the Test Explorer** — with proper pass/fail
reporting — without modifying the official *Test Runner for Java* extension.

> **0.0.9 changelog**
> - The pre-run build is now **~15x faster**: `swat-taf-runner.buildMavenArgs` (default
>   `["-o", "-Dmaven.compiler.useIncrementalCompilation=false"]`, exported via `MAVEN_ARGS`) makes
>   Maven compile only stale sources instead of the whole `taf_tests` module — measured **52s → 3.5s**
>   for a one-file edit on citrix (no-op re-check ≈ 2.6s). Caveat: after changing constants/signatures
>   in shared helpers, run a full build (`scripts/taf-run.sh -C`); drop `-o` if dependencies changed.
>
> **0.0.8 changelog**
> - New setting **`swat-taf-runner.buildBeforeRun`** (`auto` | `always` | `never`, default `auto`):
>   before the first JVM of a `taf` profile run, the plugin checks whether anything under
>   `taf_tests/src` is newer than `taf_tests/target` and, if so, runs `scripts/taf-run.sh -c`
>   (fast `mvn compile -pl taf_tests`) automatically — output is mirrored into Test Results and a
>   build failure aborts the run with the compiler output. No more remembering the manual build
>   step (JDT-LS autobuild is disabled in the swat workspace). Full builds for framework/shared
>   changes (`taf-run.sh -C`) are still manual.
>
> **0.0.7 changelog**
> - Fix the testbench pin expression. vmArgs do not reach the JVM verbatim: vscode-java-debug
>   serializes the array (`concatArgs`) and the Java debug server re-parses the string with a
>   quote-aware parser (`DebugUtility.parseArguments`) that **strips plain single quotes**. TAF
>   therefore received `bench.nameMatches(ci-329-ml66-small)` and the Poolaren JEXL evaluation
>   aborted the suite with *"variable 'ci' is undefined"*. The quotes are now backslash-escaped
>   (``bench.nameMatches(\'<name>\')``) in both the `taf` profile and the stock guard, so the JVM
>   property arrives as `bench.nameMatches('<name>')`. Double quotes were rejected: they survive
>   the parser but would break the `expression: "${testbench.expression}"` YAML scalar.
>
> **0.0.6 changelog**
> - The maas guard now also mirrors `swat-taf-runner.testbenchName` into `java.test.config`
>   (`-Dtestbench.name` / `-Dtestbench.expression`) and sets `workingDirectory` to the repo root
>   (taf-run.sh parity). Plain ▶ clicks (stock profile) therefore run like
>   `taf-run.sh -s <TestClass> <bench>` — a concrete bench is locked instead of matching every CI bench
>   and aborting with *"Could not resolve hardware declaration for any of the N test benches"*.
>
> **0.0.5 changelog**
> - The maas guard now ignores **empty** `java.test.config` objects (e.g. a leftover
>   `"java.test.config": {}` in *Machine* settings used to make the guard skip silently, so stock
>   runs kept spamming maas).
> - Entries found in outer scopes (Machine/User settings) are copied into the workspace-folder
>   value so the guard still applies; a **warning popup** is shown when a conflicting
>   `java.test.defaultConfig` prevents the guard.
>
> **0.0.4 changelog**
> - **The `taf` profile now actually runs.** vscode-java-test passes `TestKind.None` (100) to
>   every extension-registered runner (the real kind is only resolved on its built-in runner
>   path). The old `context.kind !== TestKind.TestNG` gate therefore bailed out with a warning
>   on *every* run. The gate is gone; selecting the `taf` profile is the opt-in.
> - **Maas errors are shut off for stock-profile runs too.** While
>   `swat-taf-runner.liveReport` is `false`, the extension now keeps `java.test.config` /
>   `java.test.defaultConfig` in sync so that **any** Test Explorer run — including the built-in
>   *Run Tests* / *Debug Tests* profiles — launches with
>   `-Dtaf.template=<derived no-maas template>` and `-DliveReportEnabled=false`.
>   No more `400 {"suiteFile":["This field is required."]}` spam and no up-to-30-minute
>   push-retry tail at JVM shutdown. `swat-taf-runner.guardStockRuns` (default `true`) controls
>   this; the command *SWAT TAF Runner: Re-apply maas guard to Test Explorer runs* re-syncs it.
> - A one-time warning is shown when a TAF test is launched with the stock profile (those runs
>   are neutralized, but they still don't execute the test properly — use the `taf` profile).

It launches tests exactly like `swat/scripts/taf-run.sh` does:

```
java -Ddispatcher.properties=templates/dispatcher/default.properties \
     -Dtaf.suite=<fully.qualified.TestClass[$NestedSuite]> \
     -cp <project test classpath> com.ericsson.taf.Main
```

---

## 1. How it works (architecture)

```
┌──────────────────────────────────────────────────────────────┐
│ vscjava.vscode-java-test (official, unmodified, auto-updates) │
│  • discovers TestNG test classes → Test Explorer tree         │
│  • exports registerTestProfile() (proposed API)               │
└──────────────▲───────────────────────────────────────────────┘
               │ runtime API call (no fork, no rebasing ever)
┌──────────────┴───────────────────────────────────────────────┐
│ swat-taf-runner (this extension)                              │
│  • registers "taf" Run + Debug profiles in the Test Explorer  │
│  • resolves the project classpath via the java-test JDT-LS    │
│    plugin command (vscode.java.test.junit.argument)           │
│  • starts a normal java debug session with                    │
│    mainClass = com.ericsson.taf.Main and -Dtaf.suite=<class>  │
│  • parses console output (PASSED/FAILED/SKIPPED) → test state │
└──────────────────────────────────────────────────────────────┘
```

Because it uses the official extension's **public runner API**, there is no fork
and nothing to rebase when *Test Runner for Java* updates.

---

## 2. Prerequisites (on citrix, in the swat workspace)

These are one-time workspace settings. Most should already be in
`/workspace/git/ehnxnsm/swat/.vscode/settings.json`:

```jsonc
{
  // 1) TAF tests live in src/main/java (not src/test/java).
  //    This makes JDT-LS treat ALL source folders as test source paths,
  //    so Test Runner for Java discovers the Ml66_*Test classes.
  "java.import.maven.disableTestClasspathFlag": true,

  // 2) CRITICAL: do NOT let JDT-LS build before launching.
  //    JDT-LS's ECJ compiler cannot build swat cleanly (module-info /
  //    automatic modules — see the ecj profile in the root pom) and the
  //    workspace has ~15k files. Build with Maven instead (see below).
  "java.debug.settings.forceBuildBeforeLaunch": false,

  // already present in the repo settings:
  "java.autobuild.enabled": false
}
```

Also recommended:

```jsonc
// So JDT-LS can import the project (pom uses <release>25</release>):
"java.configuration.runtimes": [
  { "name": "JavaSE-21", "path": "/app/vbuild/SLED12-x86_64/openjdk/21.0.x" },
  { "name": "JavaSE-25", "path": "/app/vbuild/SLED12-x86_64/openjdk/25.0.1", "default": true }
]
```

After changing `disableTestClasspathFlag`, run once:
**Command Palette → "Java: Clean Java Language Server Workspace" → Restart and delete**
(or at least "Maven: Reload projects"), then wait for the Java import to finish
(thumbs-up in the status bar).

**Build the code with Maven before running tests** (since JDT-LS doesn't build):

```bash
cd /workspace/git/ehnxnsm/swat
scripts/taf-run.sh -c        # fast: compile taf_tests only
scripts/taf-run.sh -C        # full: after git pull / shared module changes
```

From v0.0.8 the **fast build runs automatically** for `taf` profile runs when `taf_tests` sources
changed (`swat-taf-runner.buildBeforeRun`, default `auto` — see §6). The manual commands above are
still useful for `-C` full builds after a `git pull` or framework/`taf_shared` changes.

---

## 3. Build the VSIX (on localpc — this repo)

```bash
cd ~/repos/swat-taf-runner
npm install        # once, needs registry access
npm run compile    # type-check + emit out/extension.js
npm run package    # → swat-taf-runner-0.0.1.vsix
```

## 4. Install on citrix

Copy the VSIX to citrix, then either:

**UI (easiest):** connect VS Code to citrix (Remote-SSH), open the Extensions
view → `...` menu → **Install from VSIX...** → pick the file. It installs into
the *remote* server automatically when you're connected.

**CLI:**

```bash
scp ~/repos/swat-taf-runner/swat-taf-runner-0.0.1.vsix citrix:/tmp/
ssh citrix '~/.vscode-server/bin/*/bin/code-server --install-extension /tmp/swat-taf-runner-0.0.1.vsix'
```

The official *Test Runner for Java* (`vscjava.vscode-java-test`) is a declared
dependency — VS Code ensures it is installed and activated first.

---

## 5. Running a test (daily use)

1. Open the **Testing view** (flask icon). After the Java import finished you
   see the `taf_tests` project with all TAF test classes (from
   `taf_tests/src/main/java/...`) and the unit tests (from `src/test/java/...`).

2. **Select the `taf` profile.** The first time, click the small **dropdown
   arrow (▾) next to the ▶ Run button** in the Testing view toolbar and choose
   **`taf`**. VS Code remembers this choice — plain ▶ clicks afterwards use it.
   (The stock profile is still available as e.g. *Run Tests* — use it for JUnit
   unit tests in `src/test/java`.)

3. Click ▶ next to:
   - a **test class** (`Ml66_1p1Sdc_ActiveTxSwitchTest`) → runs
     `-Dtaf.suite=com.ericsson...Ml66_1p1Sdc_ActiveTxSwitchTest`
     (all nested suites / frame formats),
   - a **nested suite class** (e.g. `BcmSuite`) → runs
     `-Dtaf.suite=...Ml66_1p1Sdc_ActiveTxSwitchTest$BcmSuite` (single frame
     format — faster, like `taf-run.sh 'Class$Suite'`),
   - a **single method** → runs its whole class (TAF runs classes, not methods).
   - Selecting **multiple classes** runs them **sequentially**, one JVM each
     (a confirmation dialog appears above 20 classes).

4. **Debug:** use the 🐞 profile (same `taf` profile, Debug kind) — it is a
   normal Java debug session: breakpoints in test and framework code work.
   No more `taf-run.sh -d` + manual attach. Remember to recompile with Maven
   (`taf-run.sh -c`) after editing, since VS Code does not build (by design,
   see prerequisite #2).

5. **Watch progress:** live output is mirrored into **Test Results**
   (the run also appears in the Debug Console). When the JVM exits, the class
   turns green/red/yellow:
   - `FAILED` in output → **failed** (last ~100 lines attached as the message),
   - `PASSED` or exit code 0 → **passed**,
   - `SKIPPED` only → **skipped**, otherwise → **errored**.

6. Results are also uploaded by TAF itself to the regression matrix as usual:
   `https://ml-maoni.sero.wh.rnd.internal.ericsson.com/regression-matrix?...username=<you>`

---

## 6. Configuration (settings.json on citrix)

| Setting | Default | Meaning |
|---|---|---|
| `swat-taf-runner.javaHome` | `/app/vbuild/SLED12-x86_64/openjdk/25.0.1` | JDK used to **launch** the TAF JVM (`<javaHome>/bin/java`). |
| `swat-taf-runner.dispatcherProperties` | `templates/dispatcher/default.properties` | Value of `-Ddispatcher.properties`. **Empty string = standalone mode** (like `taf-run.sh -s`, bypasses the dispatcher). |
| `swat-taf-runner.testbenchName` | `""` (auto) | Pin a testbench: adds `-Dtestbench.name=X -Dtestbench.expression=bench.nameMatches('X')`. |
| `swat-taf-runner.extraVmArgs` | `[]` | Extra JVM args appended to every launch, e.g. `["-Xmx8G"]`. |
| `swat-taf-runner.liveReport` | `true` | Live maas reporting. `true` = upload to the maoni regression matrix (taf-run.sh parity). **`false` = recommended for local dev runs**: MaasReporter is removed from the TAF execution template (see below) + `-DliveReportEnabled=false`. No maas 400 spam, no up-to-30-min push-retry tail at JVM shutdown. The local JCAT html report (ml-test-logs) is still produced. |
| `swat-taf-runner.tafTemplate` | `""` | Absolute path to your own TAF execution template (yaml), passed as `-Dtaf.template`. Overrides the auto-derived no-maas template. Empty = framework default (`templates/default.yaml`). |
| `swat-taf-runner.guardStockRuns` | `true` | While `liveReport` is `false`, keep `java.test.config`/`java.test.defaultConfig` in sync so that **stock** *Run Tests* / *Debug Tests* launches also get the no-maas template + `-DliveReportEnabled=false`. This is what shuts off the maas 400 spam for accidental stock-profile runs. Existing user configs are never overwritten (the guard is skipped on conflicts — check the *Extension Host* log for a `SWAT TAF Runner:` line). |
| `swat-taf-runner.buildBeforeRun` | `"auto"` | Pre-run Maven build for `taf` profile runs. `auto` = run `scripts/taf-run.sh -c` (fast `mvn compile -pl taf_tests`) only when `taf_tests/src` is newer than `taf_tests/target`; `always` = build on every run; `never` = old behavior (build manually). Build output goes to Test Results; a failing build aborts the run with the compiler output. Full builds after framework/shared changes still need `scripts/taf-run.sh -C`. |
| `swat-taf-runner.buildMavenArgs` | `["-o", "-Dmaven.compiler.useIncrementalCompilation=false"]` | Args for the pre-run Maven build, passed via `MAVEN_ARGS` (Maven 3.9+). Defaults: offline + only-stale-sources → ~3.5s per one-file edit instead of ~52s. Set to `[]` for stock Maven behavior (recompiles all sources — but always correct). |

Example — standalone mode on a specific bench, no matrix upload:

```jsonc
"swat-taf-runner.dispatcherProperties": "",
"swat-taf-runner.testbenchName": "ci-336",
"swat-taf-runner.liveReport": false
```

### About the maas `400 suiteFile required` errors

For **ad-hoc class runs** (`-Dtaf.suite=<FQCN>`, exactly what `taf-run.sh <Class>` and
this extension both do), TAF reports SETUP/TEARDOWN events to maas with
`suiteFile = null` (the suite path is only populated for suite-XML/factory-driven
runs; see `MaasReporter.createBeforeSuiteDataMap` → `tafTestTree.getSuitePath()`).
Maas rejects those pushes with `400 {"suiteFile":["This field is required."]}`.
This is **framework behavior, identical under `taf-run.sh`** — verify with
`scripts/taf-run.sh -v SecondaryNtpTests` if in doubt.

Consequences:

- repeated `Failed to push JSON` ERROR spam during the run,
- at JVM shutdown, `HttpPostJsonAsync.join()` retries the rejected pushes for
  **5–30 minutes** before the process exits — the run looks "stuck/looping" at
  the end,
- those events are missing from the maoni matrix (TEST verdict pushes may still
  succeed — check your matrix page).

**Fix for local dev runs (v0.0.3+):** set `"swat-taf-runner.liveReport": false`.
The extension then derives a **maas-free execution template**: it reads the repo's
own `framework/taf_core/src/main/resources/templates/default.yaml`, removes the
`MaasReporter` reporter entry, writes the result to the extension's global-storage
dir, and launches with `-Dtaf.template=<derived file>` (plus
`-DliveReportEnabled=false` for the dispatcher side). Because the derived file is
regenerated from the repo (on activation and on every `taf` launch), it
automatically tracks framework changes. System properties override the properties
file (`TafProperties`: *"System property already defined, ignoring value from
properties file"*), so `-Dtaf.template` wins over `templates/default.properties`.

**Fix for stock-profile runs (v0.0.4+):** the `swat-taf-runner.*` settings above only
apply to launches started by the `taf` profile — if you click ▶ while the stock
profile is selected, the run used to spam maas for up to 30 minutes anyway. While
`liveReport` is `false`, the extension therefore **also injects the no-maas args
into `java.test.config`** (and points `java.test.defaultConfig` at that entry), so
that every stock *Run Tests* / *Debug Tests* launch starts with
`-Dtaf.template=<derived file> -DliveReportEnabled=false`. The guard is
idempotent, is removed again when you set `liveReport` back to `true` (or
`guardStockRuns` to `false`), and never overwrites existing user configurations —
if `java.test.config`/`java.test.defaultConfig` are already customized in a
conflicting way it is skipped and a `SWAT TAF Runner:` line is logged to the
*Extension Host* output. Re-apply manually any time via the command
*SWAT TAF Runner: Re-apply maas guard to Test Explorer runs*.

Note: the guard only silences the reporter; a TAF test run with the stock profile
still does **not** execute properly (no dispatcher, no proper bench setup), so you
get a one-time warning and should select the `taf` profile for real runs. The `taf`
profile itself is now fully functional (`TestKind.None` API quirk fixed in v0.0.4 —
before that it bailed out with a warning on every run).

Why not just `-DliveReportEnabled=false`? That flag is consumed by the
**dispatcher-side** protocol (`StaticSuiteProtocol`) and only skips dispatcher
live-report processing. The maas pushes come from `MaasReporter`, which is
declared unconditionally in the **execution** template (`taf.template` →
`templates/default.yaml`) — only replacing that template removes it.

If you prefer full control, maintain your own template copy and point
`swat-taf-runner.tafTemplate` at it.

The proper long-term fix belongs to the TAF framework (populate `suiteFile` for
ad-hoc runs / skip those pushes) — consider filing an MTAFE ticket.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| No TAF tests in the Testing view | `java.import.maven.disableTestClasspathFlag` missing or set after import → set it, then *Java: Clean Java Language Server Workspace* and re-import. |
| "Failed to resolve launch arguments" | JDT-LS is still importing the Maven projects — wait for the status-bar thumbs-up and retry. |
| Launch dies with tons of compile errors | `java.debug.settings.forceBuildBeforeLaunch` is `true` (workspace settings override machine settings) → set it to `false`; build with Maven (`taf-run.sh -c`). |
| Tests run but breakpoints are stale/not hit | You edited code without recompiling. With `swat-taf-runner.buildBeforeRun: auto` (default) the `taf` profile rebuilds `taf_tests` automatically; framework/`taf_shared` changes still need `scripts/taf-run.sh -C`. |
| Run aborts with `TAF build failed (scripts/taf-run.sh -c)` | The pre-run Maven build failed — read the compiler output in Test Results (or run `scripts/taf-run.sh -c` manually). |
| Class shows "errored" | No `PASSED`/`FAILED` markers found in output — open **Test Results** and read the log (usually a framework/testbench init failure, not a test failure). |
| Wrong Java version | Set `swat-taf-runner.javaHome` to a Java 25 home. |
| JUnit unit tests (src/test/java) don't run with the taf profile | By design — the taf profile only handles TestNG/TAF tests. Use the stock *Run Tests* profile for unit tests (choose it from the ▾ dropdown). |
| **TAF test ran with the stock profile** (symptoms: setup fails on a random bench / suite aborts with `Could not resolve hardware declaration for any of the N test benches`; on ≤0.0.3 also maas `400 suiteFile required` spam and a run that never finishes) | You clicked ▶ while the **stock** profile was active — the test then runs under plain TestNG (`com.microsoft.java.test.runner.Launcher`) with **no dispatcher / no bench pin**, TAF half-bootstraps via its TestNG listener, and on ≤0.0.3 its reporter retried rejected maas pushes for up to 30 min (`HttpPostJsonAsync.join`), keeping the JVM alive. From v0.0.4 the maas spam is prevented automatically (java.test.config guard) and a one-time warning is shown. For a *real* run select the **`taf`** profile (▾ dropdown → `taf`) and rerun. Verify via the `=== TAF launch: java -Dtaf.suite=... com.ericsson.taf.Main ===` banner in Test Results. |
| Nothing happens after clicking run (≤0.0.3) | The `taf` profile bailed out immediately: vscode-java-test passes `TestKind.None` to extension-registered runners, and the old code required `TestKind.TestNG`. Fixed in v0.0.4 (the profile now launches `com.ericsson.taf.Main`). |
| Maas guard not applied (stock runs still spam) | Check the *Extension Host* output for `SWAT TAF Runner:` warnings — the guard is skipped when `java.test.config`/`java.test.defaultConfig` already contain a conflicting configuration (merge the vmArgs manually), or when the no-maas template could not be derived from `framework/taf_core/.../templates/default.yaml`. |

---

## 8. Limitations (v0.0.4)

- **Class / nested-suite granularity.** TAF executes whole classes; clicking a
  method runs its class. Per-method results are reported as the class verdict.
- Stock-profile runs of TAF tests are **neutralized, not supported**: with
  `liveReport=false` they no longer spam maas and exit quickly, but TAF still does
  not execute the test (no dispatcher/bench pin). Use the `taf` profile; a one-time
  warning reminds you when a stock TAF run is detected.
- Verdicts are parsed from console markers (`PASSED`/`FAILED`/`SKIPPED`), not
  from JCAT's structured result files. If TAF's output format changes, adjust
  `parseVerdict()` in `src/extension.ts`.
- Multiple selected classes run sequentially (one JVM per class), not in
  parallel.
- No Coverage profile.
- Depends on two stable-but-undocumented integration points of
  vscode-java-test: the `registerTestProfile` export and the JDT-LS command
  `vscode.java.test.junit.argument`. If a future update of Test Runner for Java
  breaks them, pin that extension's version (disable auto-update) and report/fix.
  (v0.0.4 also works around a third quirk: `IRunTestContext.kind` is always
  `TestKind.None` for extension-registered runners.)

## 9. Updating / uninstalling

- Update: bump `version` in `package.json`, `npm run package`, reinstall the new
  VSIX on citrix (it upgrades in place).
- Uninstall: Extensions view → SWAT TAF Test Runner → Uninstall. Your settings
  and the official Java extensions are unaffected.
