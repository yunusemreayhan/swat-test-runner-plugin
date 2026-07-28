# SWAT TAF Test Runner

A small VS Code extension that lets you **run and debug Ericsson SWAT TAF tests
(`Ml66_*Test` etc.) directly from the Test Explorer** — with proper pass/fail
reporting — without modifying the official *Test Runner for Java* extension.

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
The extension then derives a **maas-free execution template** on every launch:
it reads the repo's own `framework/taf_core/src/main/resources/templates/default.yaml`,
removes the `MaasReporter` reporter entry, writes the result to the extension's
global-storage dir, and launches with `-Dtaf.template=<derived file>` (plus
`-DliveReportEnabled=false` for the dispatcher side). Because the derived file is
regenerated from the repo on each launch, it automatically tracks framework
changes. System properties override the properties file
(`TafProperties`: *"System property already defined, ignoring value from properties file"*),
so `-Dtaf.template` wins over `templates/default.properties`.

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
| Tests run but breakpoints are stale/not hit | You edited code without recompiling — VS Code does not build; run `taf-run.sh -c` and retry. |
| Class shows "errored" | No `PASSED`/`FAILED` markers found in output — open **Test Results** and read the log (usually a framework/testbench init failure, not a test failure). |
| Wrong Java version | Set `swat-taf-runner.javaHome` to a Java 25 home. |
| JUnit unit tests (src/test/java) don't run with the taf profile | By design — the taf profile only handles TestNG/TAF tests. Use the stock *Run Tests* profile for unit tests (choose it from the ▾ dropdown). |
| **TAF test ran with the stock profile by mistake** (symptoms: setup fails on a random bench, maas `400 suiteFile required` spam, run never finishes) | You clicked ▶ while the **stock** profile was active — the test then runs under plain TestNG (`com.microsoft.java.test.runner.Launcher`) with **no dispatcher / no bench booking**, TAF half-bootstraps via its TestNG listener, and its reporter retries rejected maas pushes for up to 30 min (`HttpPostJsonAsync.join`), keeping the JVM alive. Fix: select the **`taf`** profile (▾ dropdown → `taf`) so it's the default, stop the hung debug session (■ button), and rerun. Verify via the `=== TAF launch: java -Dtaf.suite=... com.ericsson.taf.Main ===` banner in Test Results. |
| Nothing happens after clicking run | Check that the selected profile is `taf` (▾ dropdown). Also check the extension host log: *Output → Extension Host (Remote)* for `SWAT TAF Runner` lines. |

---

## 8. Limitations (v0.0.1)

- **Class / nested-suite granularity.** TAF executes whole classes; clicking a
  method runs its class. Per-method results are reported as the class verdict.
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

## 9. Updating / uninstalling

- Update: bump `version` in `package.json`, `npm run package`, reinstall the new
  VSIX on citrix (it upgrades in place).
- Uninstall: Extensions view → SWAT TAF Test Runner → Uninstall. Your settings
  and the official Java extensions are unaffected.
