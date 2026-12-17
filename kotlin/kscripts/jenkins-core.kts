// Generic Jenkins CLI library: config, HTTP, every command, and the dispatcher.
// Knows nothing about a particular server. Entry points import it with
// `@file:Import("jenkins-core.kts")` and call `runCli(args)`:
//   - jenkins-cli.main.kts (dotfiles `jenkins`): any server, set with `init` or JENKINS_URL
//   - bl-jenkins.main.kts (bandlab-brain): pins its server and adds jobs, commands and guide text
// The settings below are what an entry point may set before calling runCli.

import kotlinx.serialization.json.*
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.util.Base64

// ── Extension points ──────────────────────────────────────────────────────
// Name shown in usage and error messages.
var cliName = "jenkins"
// A server the entry point always talks to. When set, it wins over JENKINS_URL and the config file.
var pinnedJenkinsUrl: String? = null
// Extra sections appended to `help` and `skill`.
var extraUsage = ""
var extraSkill = ""
// Extra commands, checked before the built-in ones. Each gets the arguments after the command name.
val extraCommands = linkedMapOf<String, (List<String>) -> Unit>()
// Cleans a Coverage report module name, e.g. to drop a report tool's prefix.
var coverageModuleName: (String) -> String = { it }

// ── Config ────────────────────────────────────────────────────────────────
// Server URL resolution: pinned by the entry point > JENKINS_URL env var > ~/.config/jenkins-cli/config.
val configFile = File(
    System.getenv("XDG_CONFIG_HOME")?.takeIf { it.isNotBlank() } ?: "${System.getProperty("user.home")}/.config",
    "jenkins-cli/config"
)

fun normalizeJenkinsUrl(raw: String): String {
    val withScheme = if (raw.startsWith("http://") || raw.startsWith("https://")) raw else "https://$raw"
    val trimmed = withScheme.trimEnd('/')
    require(runCatching { URI(trimmed).host }.getOrNull() != null) { "Invalid Jenkins URL: $raw" }
    return trimmed
}

fun configuredJenkinsUrl(): String? =
    configFile.takeIf { it.isFile }?.readLines()
        ?.map { it.trim() }
        ?.firstOrNull { it.startsWith("url=") }
        ?.substringAfter('=')
        ?.trim()
        ?.takeIf { it.isNotEmpty() }

// Lazy so `init`, `help` and `skill` work before any server is configured.
val jenkinsBaseUrl: String by lazy {
    val raw = pinnedJenkinsUrl
        ?: System.getenv("JENKINS_URL")?.takeIf { it.isNotBlank() }
        ?: configuredJenkinsUrl()
        ?: error("No Jenkins server configured. Run `$cliName init <url>` or set JENKINS_URL.")
    try {
        normalizeJenkinsUrl(raw)
    } catch (e: IllegalArgumentException) {
        error("${e.message}. Run `$cliName init` or edit ${configFile.absolutePath}")
    }
}

// Host rewrite rules: one `from.host = to.host` per line, `#` for comments. Links from other
// systems can point at a retired host that redirects to the live one, and the redirect drops the
// Authorization header, so requests to it come back 403. Rewriting before the request avoids that.
val hostRewritesFile = File(configFile.parentFile, "host-rewrites")

val hostRewrites: Map<String, String> by lazy {
    hostRewritesFile.takeIf { it.isFile }?.readLines().orEmpty()
        .map { it.substringBefore('#').trim() }
        .filter { it.isNotEmpty() }
        .associate { line ->
            val from = line.substringBefore('=', missingDelimiterValue = "").trim().lowercase()
            val to = line.substringAfter('=', missingDelimiterValue = "").trim()
            require(from.isNotEmpty() && to.isNotEmpty()) {
                "Invalid rule '$line' in ${hostRewritesFile.absolutePath}, expected `from.host = to.host`"
            }
            from to to
        }
}

fun rewriteHost(url: String): String {
    val match = Regex("^(https?://)([^/:?#]+)", RegexOption.IGNORE_CASE).find(url) ?: return url
    val to = hostRewrites[match.groupValues[2].lowercase()] ?: return url
    return match.groupValues[1] + to + url.substring(match.range.last + 1)
}

// Credentials stay in the environment so they never end up in a dotfile.
val user = System.getenv("JENKINS_USER")
val auth: String by lazy {
    val u = user ?: error("Missing JENKINS_USER env var")
    val token = System.getenv("JENKINS_TOKEN") ?: error("Missing JENKINS_TOKEN env var")
    "Basic " + Base64.getEncoder().encodeToString("$u:$token".toByteArray())
}

// Job presets: a short name plus documented parameters, for `run-job`, `run`, `jobs` and name lookup.
// Empty here. An entry point registers its server's jobs. `path` is relative to the server
// (e.g. `job/foo`) or a full URL.
val jobs = linkedMapOf<String, JobDef>()

fun availableJobsHint(): String =
    if (jobs.isEmpty()) "No job presets are registered, so pass the job's full URL."
    else "Available: ${jobs.keys.joinToString(", ")}"

data class ParamDef(val name: String, val desc: String, val default: String? = null, val required: Boolean = true)
data class JobDef(val path: String, val params: List<ParamDef>) {
    val url: String get() = if (path.startsWith("http://") || path.startsWith("https://")) path
        else "$jenkinsBaseUrl/${path.trimStart('/')}"
}

// ── Help ──────────────────────────────────────────────────────────────────
fun printUsage() {
    println(
        """
        Usage: $cliName <command> [args]

        Commands:
          init [jenkinsUrl]                    Save the server URL to ~/.config/jenkins-cli/config
          test-report <buildOrTestReportUrl>   Show build cause, summary, and failed tests
          run-job <jobName> [key=value...] [--follow|--log]
                                               Trigger a build non-interactively
          run [<jobName>] [--follow|--log]     Interactive mode — pick or enter params
          jobs                                 List configured jobs and their parameters
          warnings <build-or-origin-url>       Show static analysis warnings
          coverage <build-or-job> [modules|files] [--filter text] [--limit N]
                                               Show a build's Coverage report: totals, then modules or files
                                               sorted by missed lines (job ref = last completed build)
          get-job-config <name-or-url>         Print a job's config.xml
          update-job-config <name-or-url> <config-file>
                                               Update a job's config.xml (full replace)
          create-job <new-name> <config-file>  Create a job from a config.xml (copy: get-job-config, edit, create-job)
          rename-job <name-or-url> <new-name>  Rename a job (build history and config are kept)
          failure-causes [filter]              List Build Failure Analyzer causes (id, name, categories)
          failure-causes get <id>              Show a cause's description and indication patterns
          failure-causes create <cause.json>   Create a cause from JSON
          failure-causes update <id> <cause.json>
                                               Update a cause from JSON
          validate <jenkinsfile> [jenkins-url] Check a declarative Jenkinsfile's syntax on the server
          build-info <job>/<buildNumber>       Show a build's result and parameters
                     or <build-url>
          builds <name-or-url> [limit]          List recent builds (default 10) with results
          trigger <job-url> [key=value...] [--follow|--log]
                                               Trigger a build by URL (for jobs not in `jobs` map)
          rebuild <name-or-url> [--follow|--log]
                                               Rebuild last failed build with its same parameters
          queue <queue-url-or-id> [timeout]    Wait until a queued item starts; prints build URL (default 300s)
          wait <build-url|queue-url|queue-id> [--log] [--timeout <sec>]
                                               Follow a build to its end: stages as they start (or the
                                               whole log with --log), the result, and the failures report
                                               if it did not succeed. Exit 0 on SUCCESS, 1 for any other
                                               result, 2 on timeout (default 3600s, 0 = none). --follow
                                               on run-job, run, trigger and rebuild does this afterwards.
          abort <build-url>                    Stop a running build (no-op if it already finished)
          console <build-url> [head|tail|range:start:len] [bytes] [--refresh]
                                               Read a build's console log (tail by default, 12k bytes)
          failures <build-url> [--limit N] [--refresh]
                                               Why a build failed: failed tests, quality gates, known
                                               causes, build scan, and failure lines from the log
          artifacts <build-url>                List files archived by a build (with sizes)
          download <artifact-url> [outPath]    Download an artifact, or resolve from latest
                   <job-url> <relativePath> [outPath]
          config-history <name-or-url> [timestamp]
                                               List config versions (who/when); pass timestamp to download it
          plugins [substring]                  List installed plugins, optionally filtered
          credentials [substring]              List credentials (optionally filtered by id/desc/type)
          credential <id> [outPath]            Fetch credential value (prints text or saves file)
          skill                                Agent-facing usage guide for this CLI

        Environment:
          JENKINS_USER    Jenkins username (LDAP)
          JENKINS_TOKEN   Jenkins API token
          JENKINS_URL     Overrides the configured server URL

        Config:
          ~/.config/jenkins-cli/config   Set with `init`, overridden by JENKINS_URL
          ~/.config/jenkins-cli/host-rewrites
                                         `from.host = to.host` per line, applied to every URL

        Examples:
          $cliName init https://jenkins.example.com
          $cliName test-report https://jenkins.example.com/job/my-job/123
          $cliName trigger https://jenkins.example.com/job/my-job branch=main 'targets=["class com.example.FooTest"]'
          $cliName wait https://jenkins.example.com/job/my-job/124
          $cliName warnings https://jenkins.example.com/job/my-job/123/
          $cliName warnings https://jenkins.example.com/job/my-job/123/analysis/origin.-1125574399/
        """.trimIndent()
    )
    if (extraUsage.isNotBlank()) println("\n" + extraUsage.trimIndent())
}

// ── init ──────────────────────────────────────────────────────────────────
fun initConfig(args: List<String>) {
    val existing = configuredJenkinsUrl()
    val input = args.firstOrNull()?.takeIf { it.isNotBlank() } ?: run {
        print("Jenkins URL${existing?.let { " [$it]" } ?: ""}: ")
        readLine()?.trim()?.takeIf { it.isNotEmpty() }
    }
    val url = normalizeJenkinsUrl(input ?: existing ?: error("No URL given. Usage: $cliName init <jenkinsUrl>"))
    configFile.parentFile?.mkdirs()
    configFile.writeText(
        "# Jenkins server for jenkins-cli\n" +
            "# Overridden by the JENKINS_URL env var\n" +
            "url=$url\n"
    )
    println("─── Jenkins config ────────────────────────")
    println("  Config: ${configFile.absolutePath}")
    println("  URL: $url")
    println()
    println("  Auth stays in env vars: JENKINS_USER, JENKINS_TOKEN")
}

// ── HTTP helpers ──────────────────────────────────────────────────────────
// Safely extract string from JsonElement, treating JsonNull / missing keys as null
fun JsonObject?.str(key: String): String? {
    val el = this?.get(key) ?: return null
    if (el is JsonNull) return null
    return (el as? JsonPrimitive)?.content
}

fun JsonObject?.int(key: String): Int? = this.str(key)?.toIntOrNull()

fun JsonObject?.double(key: String): Double? = this.str(key)?.toDoubleOrNull()

fun JsonObject?.long(key: String): Long? = this.str(key)?.toLongOrNull()

fun secureJenkinsUrl(rawUrl: String): String {
    val url = rewriteHost(rawUrl)
    val uri = URI(url)
    val base = URI(jenkinsBaseUrl)
    return if (
        uri.scheme.equals("http", ignoreCase = true) &&
        base.scheme.equals("https", ignoreCase = true) &&
        uri.host.equals(base.host, ignoreCase = true)
    ) {
        url.replaceFirst(Regex("^http:", RegexOption.IGNORE_CASE), "https:")
    } else url
}

fun fetchUrl(
    url: String,
    method: String = "GET",
    followRedirects: Boolean = true
): HttpURLConnection {
    val sanitized = secureJenkinsUrl(url.replace("{", "%7B").replace("}", "%7D"))
    val conn = URI(sanitized).toURL().openConnection() as HttpURLConnection
    conn.requestMethod = method
    conn.setRequestProperty("Authorization", auth)
    conn.instanceFollowRedirects = followRedirects
    return conn
}

fun fetchJson(url: String): JsonElement =
    Json.parseToJsonElement(fetchUrl(url).inputStream.bufferedReader().readText())

// A pipeline exposes an interim `result` (e.g. SUCCESS) while still running, before post steps such as
// `junit` can turn it UNSTABLE. Only a finished build's result is final.
fun buildResult(build: JsonObject): String {
    val result = build.str("result")
    return when {
        build.str("building") == "true" -> if (result == null) "BUILDING" else "BUILDING (interim: $result)"
        else -> result ?: "?"
    }
}

// Values carry JSON (run_ui_tests `targets`, `devices`) and `&`/`=`/`+`, so every key and value is
// percent-encoded. Spaces become %20, not `+`, so the value means the same in any query parser.
fun buildQuery(params: List<Pair<String, String>>): String {
    fun enc(text: String) = java.net.URLEncoder.encode(text, "UTF-8").replace("+", "%20")
    return params.joinToString("&") { "${enc(it.first)}=${enc(it.second)}" }
}

// ── run-job (non-interactive) ─────────────────────────────────────────────
fun runJob(jobName: String, rawArgs: List<String>) {
    val def = jobs[jobName] ?: error("Unknown job '$jobName'. ${availableJobsHint()}")
    val (args, follow) = takeFollowFlags(rawArgs)
    val cliParams = args.associate { p ->
        val eq = p.indexOf('=')
        if (eq <= 0) error("Invalid param format '$p' — use key=value")
        p.substring(0, eq) to p.substring(eq + 1)
    }
    val resolved = def.params.map { p ->
        val value = cliParams[p.name] ?: p.default ?: if (p.required) error("Missing required parameter: ${p.name}=<value>") else null
        value?.let { p.name to it }
    }.filterNotNull()
    runJobInternal(jobName, def, resolved, follow)
}

// ── run (interactive) ─────────────────────────────────────────────────────
fun interactiveRun(jobName: String?, follow: FollowOptions?) {
    val selectedName = if (jobName != null && jobName in jobs) {
        jobName
    } else {
        println("Available jobs:")
        val names = jobs.keys.toList()
        names.forEachIndexed { i, n -> println("  ${i + 1}. $n  → ${jobs[n]!!.url}") }
        print("\nJob name or number: ")
        val input = readLine()?.trim().orEmpty()
        names.firstOrNull { it == input }
            ?: input.toIntOrNull()?.let { i -> names.getOrNull(i - 1) }
            ?: error("Invalid selection: $input")
    }
    val def = jobs[selectedName]!!
    val resolved = mutableListOf<Pair<String, String>>()
    for (p in def.params) {
        val prompt = if (p.default != null) "${p.name} [${p.default}]: " else "${p.name}: "
        while (true) {
            print(prompt)
            val input = readLine()?.trim().orEmpty()
            val value = input.ifBlank { p.default }
            if (value != null) { resolved.add(p.name to value); break }
            if (!p.required) break
            println("  This parameter is required")
        }
    }
    runJobInternal(selectedName, def, resolved, follow)
}

// POSTs buildWithParameters, prints the status and the queue URL, and returns the queue URL.
fun requestBuild(jobUrl: String, query: String): String? {
    val conn = fetchUrl("$jobUrl/buildWithParameters?$query", method = "POST", followRedirects = false)
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    val queueUrl = conn.getHeaderField("Location")?.let { loc ->
        secureJenkinsUrl(if (loc.startsWith("http")) loc else jobUrl.substringBefore("/job/") + loc)
    }
    println("  Status: $status")
    if (queueUrl != null) println("  Queue: $queueUrl")
    return queueUrl
}

// With --follow, a write command hands its queue item to `wait`, which exits with the build's result.
fun followQueued(queueUrl: String?, follow: FollowOptions?) {
    if (follow == null) return
    println()
    waitFor(queueUrl ?: error("Jenkins returned no queue URL, so there is no build to follow."), follow, announce = false)
}

fun runJobInternal(jobName: String, def: JobDef, resolved: List<Pair<String, String>>, follow: FollowOptions?) {
    val jobUrl = secureJenkinsUrl(def.url.trimEnd('/'))

    println("─── Triggering build ───────────────────────")
    println("  Job: $jobName ($jobUrl)")
    println("  Parameters: ${resolved.joinToString(" ") { "${it.first}=${it.second}" }}")
    println("  Sending request...")

    val queueUrl = requestBuild(jobUrl, buildQuery(resolved))
    followQueued(queueUrl, follow)
    println()

    if (queueUrl != null) {
        val queueApiUrl = queueUrl.trimEnd('/') + "/api/json?tree=executable[number,url]"
        println("  Waiting for build to start...")
        for (i in 1..30) {
            Thread.sleep(2000)
            try {
                val qJson = fetchJson(queueApiUrl).jsonObject
                val executable = qJson["executable"]?.jsonObject
                if (executable != null) {
                    val num = executable.int("number")
                    val buildUrlResult = executable.str("url").orEmpty()
                    println("  ✔ Build #$num started")
                    println("  URL: ${secureJenkinsUrl(buildUrlResult.ifBlank { "${jobUrl}/${num}/" })}")
                    return
                }
            } catch (_: Exception) { }
        }
        println("  Timed out waiting for build to start (60s)")
    }
}

// ── test-report ───────────────────────────────────────────────────────────
fun testReport(url: String) {
    val cleanUrl = url.trimEnd('/')
    val buildUrl = if (cleanUrl.endsWith("/testReport")) cleanUrl.removeSuffix("/testReport") else cleanUrl
    val testReportUrl = "$buildUrl/testReport"

    // Build cause
    val causeApiUrl = "$buildUrl/api/json?tree=actions[causes[shortDescription,userId,userName,upstreamProject,upstreamBuild,upstreamUrl]]"
    val buildJson = fetchJson(causeApiUrl)
    val causes = mutableListOf<String>()
    for (action in buildJson.jsonObject["actions"]?.jsonArray ?: emptyList()) {
        for (cause in action.jsonObject["causes"]?.jsonArray ?: continue) {
            val desc = cause.jsonObject.str("shortDescription")
            if (!desc.isNullOrBlank()) causes.add(desc)
        }
    }

    println("─── Build Cause ───────────────────────────")
    if (causes.isEmpty()) println("  (no cause information)") else causes.forEach { println("  • $it") }
    println()

    // Test report (summary + suites) — use errorStackTrace (Jenkins field name)
    val reportApiUrl = "$testReportUrl/api/json?tree=totalCount,failCount,skipCount,duration,suites[cases[className,name,status,errorDetails,errorStackTrace]]"
    val json = try {
        fetchJson(reportApiUrl).jsonObject
    } catch (_: java.io.FileNotFoundException) {
        val result = buildResult(fetchJson("$buildUrl/api/json?tree=result,building").jsonObject)
        println("No test report on this build (result: $result).")
        if (result.startsWith("BUILDING")) println("JUnit results are recorded near the end of the run. Retry once it finishes.")
        return
    }

    // Count cases directly for an accurate total
    val suites = json["suites"]?.jsonArray ?: emptyList()
    val allCases = suites.flatMap { it.jsonObject["cases"]?.jsonArray ?: emptyList() }
    val caseTotal = allCases.size
    val caseFailed = allCases.count {
        val s = it.jsonObject.str("status")
        s == "FAILED" || s == "REGRESSION"
    }
    val caseSkipped = allCases.count { it.jsonObject.str("status") == "SKIPPED" }

    val failed = json.int("failCount")?.takeIf { it > 0 } ?: caseFailed
    val skipped = json.int("skipCount")?.takeIf { it > 0 } ?: caseSkipped
    val total = json.int("totalCount")?.takeIf { it > 0 } ?: caseTotal
    val passed = total - failed - skipped
    val durationMs = json.double("duration") ?: 0.0

    println("─── Summary ───────────────────────────────")
    println("  Total: $total  Passed: $passed  Failed: $failed  Skipped: $skipped  Duration: ${"%.1f".format(durationMs / 1000.0)}s")
    println()

    var failures = 0
    for (suite in suites) {
        val cases = suite.jsonObject["cases"]?.jsonArray ?: continue
        for (c in cases) {
            val obj = c.jsonObject
            val status = obj.str("status") ?: continue
            if (status == "FAILED" || status == "REGRESSION") {
                failures++
                val className = obj.str("className").orEmpty()
                val testName = obj.str("name").orEmpty()
                val errorDetails = obj.str("errorDetails").orEmpty()
                val stackTrace = obj.str("errorStackTrace").orEmpty()

                println("─── FAILED #$failures ───────────────────────")
                println("Test: $className.$testName")
                if (errorDetails.isNotBlank()) println("Error: $errorDetails")
                if (stackTrace.isNotBlank()) {
                    stackTrace.lines().take(15).forEach { println("  $it") }
                    if (stackTrace.lines().size > 15) println("  ... (${stackTrace.lines().size - 15} more lines)")
                }
                println()
            }
        }
    }

    if (failures == 0) println("✓ No failures found in test report")
}

// ── warnings ──────────────────────────────────────────────────────────────
fun showWarnings(url: String) {
    val cleanUrl = url.trimEnd('/')
    val isOriginUrl = cleanUrl.contains("/analysis/origin.")

    val (summaryUrl, issuesUrl) = if (isOriginUrl) {
        Pair(cleanUrl + "/api/json", cleanUrl + "/api/json")
    } else {
        Pair(cleanUrl + "/analysis/api/json", cleanUrl + "/analysis/all/api/json")
    }

    // Fetch issues
    val issuesJson = fetchJson(issuesUrl).jsonObject
    val issues = issuesJson["issues"]?.jsonArray ?: emptyList()

    // Summary
    val total = issues.size
    val bySeverity = issues.groupBy { it.jsonObject.str("severity") ?: "UNKNOWN" }
    val byOrigin = issues.groupBy { it.jsonObject.str("originName") ?: it.jsonObject.str("origin") ?: "Unknown" }

    println("─── Static Analysis Warnings ───────────────")
    println("  Total: $total")
    for ((sev, list) in bySeverity.toSortedMap()) {
        println("    $sev: ${list.size}")
    }
    println()

    if (!isOriginUrl) {
        try {
            val summaryJson = fetchJson(summaryUrl).jsonObject
            val qg = summaryJson["qualityGates"]?.jsonObject
            if (qg != null) {
                println("  Quality Gate: ${qg.str("overallResult") ?: "N/A"}")
                for (item in qg["resultItems"]?.jsonArray ?: emptyList()) {
                    val gate = item.jsonObject
                    println("    ${gate.str("qualityGate") ?: "?"}: ${gate.str("result") ?: "?"} (${gate.str("value") ?: "?"} / threshold ${gate.str("threshold") ?: "?"})")
                }
                println()
            }
        } catch (_: Exception) { /* summary may not be available */ }
    }

    // Group by origin/tool
    for ((origin, originIssues) in byOrigin) {
        println("─── $origin (${originIssues.size}) ─────────────────────")
        for (issue in originIssues) {
            val obj = issue.jsonObject
            val file = obj.str("baseName") ?: obj.str("fileName")?.substringAfterLast("/") ?: "?"
            val line = obj.int("lineStart")?.toString() ?: "?"
            val sev = obj.str("severity") ?: "?"
            val msg = obj.str("message") ?: "?"

            println("  $file:$line [$sev] $msg")
        }
        println()
    }

    if (issues.isEmpty()) println("  ✓ No warnings found")
}

// ── coverage ──────────────────────────────────────────────────────────────
data class CoverageRow(val module: String, val path: String, val covered: Int, val missed: Int)

fun coveragePercent(covered: Int, missed: Int): String =
    if (covered + missed == 0) "    -" else "%5.1f%%".format(covered * 100.0 / (covered + missed))

fun showCoverage(ref: String, view: String, filter: String?, limit: Int) {
    val url = if (ref.startsWith("http://") || ref.startsWith("https://")) secureJenkinsUrl(ref.trimEnd('/'))
        else resolveJobUrl(ref)
    val uri = URI(url)
    val match = Regex("""^(.*?)(?:/view/[^/]+)*((?:/job/[^/]+)+)(?:/(\d+|last\w*Build))?(?:/([^/]+))?(?:/.*)?$""")
        .find(uri.rawPath) ?: error("Not a job or build URL: $ref")
    val (contextPath, jobPath, buildRef, actionSegment) = match.destructured
    // recordCoverage(id: ...) names the action's URL; the BandLab job uses the default `coverage`.
    val actionId = actionSegment.takeIf { it.startsWith("coverage") } ?: "coverage"
    val root = "${uri.scheme}://${uri.rawAuthority}$contextPath"
    val build = fetchJson("$root$jobPath/${buildRef.ifEmpty { "lastCompletedBuild" }}/api/json?tree=number,result,building,displayName")
        .jsonObject
    val number = build.int("number") ?: error("No build found for $ref")
    val buildUrl = "$root$jobPath/$number"
    val jobName = jobPath.split("/job/").filter { it.isNotEmpty() }
        .joinToString("/") { java.net.URLDecoder.decode(it, "UTF-8") }

    val summary = try {
        fetchJson("$buildUrl/$actionId/api/json").jsonObject
    } catch (_: java.io.FileNotFoundException) {
        println("No Coverage report on $buildUrl (result: ${buildResult(build)}).")
        return
    }

    println("─── Coverage ──────────────────────────────")
    println("  Build: ${build.str("displayName")} (${buildResult(build)})")
    println("  Report: $buildUrl/$actionId/")
    println("  Reference build: ${summary.str("referenceBuild") ?: "-"}")
    for ((label, key) in listOf("Project" to "projectStatistics", "Project delta" to "projectDelta",
        "Modified lines" to "modifiedLinesStatistics", "Modified files" to "modifiedFilesStatistics")) {
        val stats = summary[key] as? JsonObject
        if (stats.isNullOrEmpty()) continue
        println("  $label: " + stats.entries.joinToString("  ") { (k, v) -> "$k ${v.jsonPrimitive.content}" })
    }
    val gate = summary["qualityGates"] as? JsonObject
    if (gate != null && gate.str("overallResult") != "INACTIVE") println("  Quality gate: ${gate.str("overallResult")}")
    println()

    // The plugin's REST API stops at project totals. The module and file tree lives on the build
    // action, so a read-only script walks it. Line coverage only, which is what the report leads with.
    val quotedJob = jobName.replace("\\", "\\\\").replace("'", "\\'")
    val groovy = """
        import edu.hm.hafner.coverage.Metric
        def build = jenkins.model.Jenkins.get().getItemByFullName('$quotedJob')?.getBuildByNumber($number)
        def action = build?.getActions(io.jenkins.plugins.coverage.metrics.steps.CoverageBuildAction)?.find { it.urlName == '$actionId' }
        if (action == null) { println 'ERROR no coverage action'; return }
        def lines = { n -> def v = n.getValue(Metric.LINE); v.isPresent() ? "${'$'}{v.get().covered}\t${'$'}{v.get().missed}" : "0\t0" }
        action.result.children.each { m ->
            def files = m.allFileNodes
            if (files.isEmpty()) println "${'$'}{m.name}\t\t${'$'}{lines(m)}"
            files.each { f -> println "${'$'}{m.name}\t${'$'}{f.relativePath}\t${'$'}{lines(f)}" }
        }
        null // the script console appends `Result: <value>` for a non-null last expression
    """.trimIndent()
    val raw = executeGroovy(groovy, root)
    val rows = raw.lines().filter { it.isNotBlank() }.map { line ->
        val cols = line.split('\t')
        require(cols.size == 4 && cols[2].toIntOrNull() != null) {
            "Unexpected script output: ${raw.take(1500)}"
        }
        CoverageRow(coverageModuleName(cols[0]), cols[1], cols[2].toInt(), cols[3].toInt())
    }

    val needle = filter?.lowercase()
    fun printRows(header: String, items: List<Triple<String, Int, Int>>) {
        val shown = if (limit > 0) items.take(limit) else items
        println("─── $header ─────────────────────")
        println("   missed  line%   lines  name")
        for ((name, covered, missed) in shown) {
            println("  %7d  %s  %6d  %s".format(missed, coveragePercent(covered, missed), covered + missed, name))
        }
        if (shown.size < items.size) println("  … ${items.size - shown.size} more (--limit 0 for all)")
        if (items.isEmpty()) println("  (no rows${if (filter != null) " match '$filter'" else ""})")
    }

    if (view == "files") {
        val files = rows.filter { it.path.isNotEmpty() }
            .filter { needle == null || it.module.lowercase().contains(needle) || it.path.lowercase().contains(needle) }
            .sortedByDescending { it.missed }
        printRows("Files by missed lines (${files.size})", files.map { Triple("${it.path}  [${it.module}]", it.covered, it.missed) })
    } else {
        val modules = rows.groupBy { it.module }
            .map { (name, list) -> Triple(name, list.sumOf { it.covered }, list.sumOf { it.missed }) }
            .filter { needle == null || it.first.lowercase().contains(needle) }
            .sortedByDescending { it.third }
        val zero = modules.count { it.second == 0 && it.third > 0 }
        val empty = modules.count { it.second + it.third == 0 }
        printRows("Modules by missed lines (${modules.size}, $zero at 0%, $empty without lines)", modules)
    }
}

// ── get-job-config ─────────────────────────────────────────────────────────
fun resolveJobUrl(ref: String): String =
    secureJenkinsUrl(
        jobs[ref]?.url?.trimEnd('/')
            ?: if (ref.startsWith("http://") || ref.startsWith("https://")) ref.trimEnd('/')
            else error("Unknown job '$ref'. ${availableJobsHint()}")
    )

fun getJobConfig(ref: String) {
    val jobUrl = resolveJobUrl(ref)
    val configUrl = "$jobUrl/config.xml"
    System.err.println("─── Job Config ───────────────────────────")
    System.err.println("  Job: $jobUrl")
    System.err.println("  Fetching $configUrl ...")
    System.err.println()
    val xml = fetchUrl(configUrl).inputStream.bufferedReader().readText()
    print(xml)
}

// ── update-job-config ─────────────────────────────────────────────────────
fun updateJobConfig(ref: String, configFile: String) {
    val jobUrl = resolveJobUrl(ref)
    val configUrl = "$jobUrl/config.xml"
    val xml = File(configFile).readText()
    println("─── Update Job Config ─────────────────────")
    println("  Job: $jobUrl")
    println("  Sending ${xml.length} bytes from $configFile ...")
    val conn = fetchUrl(configUrl, method = "POST", followRedirects = false)
    conn.setRequestProperty("Content-Type", "application/xml")
    conn.doOutput = true
    conn.outputStream.use { it.write(xml.toByteArray()) }
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    println("  Status: $status")
}

// ── create-job ────────────────────────────────────────────────────────────
fun createJob(name: String, configFile: String) {
    require(name.isNotBlank() && '/' !in name) { "Invalid job name '$name'" }
    val encoded = java.net.URLEncoder.encode(name, "UTF-8").replace("+", "%20")
    val xml = File(configFile).readText()
    println("─── Create Job ────────────────────────────")
    println("  Job: $name")
    println("  Sending ${xml.length} bytes from $configFile ...")
    val conn = fetchUrl(secureJenkinsUrl("$jenkinsBaseUrl/createItem?name=$encoded"), method = "POST", followRedirects = false)
    conn.setRequestProperty("Content-Type", "application/xml")
    conn.doOutput = true
    conn.outputStream.use { it.write(xml.toByteArray()) }
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    println("  Status: $status")
    println("  URL: $jenkinsBaseUrl/job/$encoded/")
}

// ── rename-job ────────────────────────────────────────────────────────────
fun renameJob(ref: String, newName: String) {
    val jobUrl = resolveJobUrl(ref)
    require(newName.isNotBlank() && '/' !in newName) { "Invalid new name '$newName'" }
    val encoded = java.net.URLEncoder.encode(newName, "UTF-8").replace("+", "%20")
    println("─── Rename Job ────────────────────────────")
    println("  Job: $jobUrl")
    println("  New name: $newName")
    val conn = fetchUrl("$jobUrl/doRename?newName=$encoded", method = "POST", followRedirects = false)
    conn.doOutput = true
    conn.outputStream.use { it.write(ByteArray(0)) }
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    println("  Status: $status")
    println("  Location: ${conn.getHeaderField("Location") ?: "-"}")
}

// ── failure-causes (Build Failure Analyzer) ───────────────────────────────
val bfaUrl: String by lazy { "$jenkinsBaseUrl/failure-cause-management" }

val BFA_MULTILINE_INDICATION =
    "com.sonyericsson.jenkins.plugins.bfa.model.indication.MultilineBuildLogIndication"
val BFA_LINE_INDICATION =
    "com.sonyericsson.jenkins.plugins.bfa.model.indication.BuildLogIndication"

fun unescapeHtml(value: String): String =
    value.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")

fun fetchText(url: String): String = fetchUrl(url).inputStream.bufferedReader().readText()

fun failureCauses(filter: String?) {
    val html = fetchText("$bfaUrl/")
    val table = Regex("""<table[^>]*id="failureCausesTable".*?</table>""", RegexOption.DOT_MATCHES_ALL)
        .find(html)?.value ?: error("Could not find the failure-cause table at $bfaUrl")
    println("─── Failure Causes ──────────────────────")
    println("  Server: $bfaUrl")
    println()
    var found = 0
    for (row in Regex("""<tr>(.*?)</tr>""", RegexOption.DOT_MATCHES_ALL).findAll(table)) {
        val link = Regex("""<td><a href="([^"]+)">([^<]+)</a></td>""").find(row.value) ?: continue
        val id = link.groupValues[1]
        val name = unescapeHtml(link.groupValues[2])
        if (!name.contains(filter.orEmpty(), ignoreCase = true)) continue
        val cells = Regex("""<td[^>]*>(.*?)</td>""", RegexOption.DOT_MATCHES_ALL)
            .findAll(row.value).map { it.groupValues[1] }.toList()
        val categories = cells.getOrNull(1)
            ?.replace(Regex("<[^>]+>"), "")
            ?.let(::unescapeHtml)
            ?.trim()
            .orEmpty()
        println("  $id  $name${if (categories.isNotEmpty()) "  [$categories]" else ""}")
        found++
    }
    if (found == 0) println("  (no causes${filter?.let { " matching '$it'" } ?: ""})")
}

fun failureCause(id: String) {
    val html = fetchText("$bfaUrl/$id/")
    fun input(field: String): String? {
        val tag = Regex("""<input[^>]*name="${Regex.escape(field)}"[^>]*>""").find(html)?.value ?: return null
        return Regex("""value="([^"]*)"""").find(tag)?.groupValues?.get(1)?.let(::unescapeHtml)
    }
    fun area(field: String): String? =
        Regex("""<textarea[^>]*name="${Regex.escape(field)}"[^>]*>(.*?)</textarea>""", RegexOption.DOT_MATCHES_ALL)
            .find(html)?.groupValues?.get(1)?.let(::unescapeHtml)?.trim()

    println("─── Failure Cause ───────────────────────")
    println("  Id: ${input("_.id") ?: id}")
    println("  Name: ${input("_.name") ?: ""}")
    println("  Categories: ${input("_.categories") ?: ""}")
    println("  Comment: ${area("_.comment") ?: ""}")
    println("  Description:")
    for (line in (area("_.description") ?: "").lines()) println("    $line")
    println("  Indications:")
    for (match in Regex("""<input[^>]*name="pattern"[^>]*value="([^"]*)"""").findAll(html)) {
        val pattern = unescapeHtml(match.groupValues[1])
        if (pattern.isEmpty()) continue
        val descriptor = Regex("""descriptorId="([^"]+)"""")
            .findAll(html.substring(0, match.range.first)).lastOrNull()
            ?.groupValues?.get(1)?.substringAfterLast('.')
        println("    - ${descriptor ?: "indication"}: $pattern")
    }
}

fun saveFailureCause(id: String?, file: String) {
    val cause = Json.parseToJsonElement(File(file).readText()).jsonObject
    val form = buildJsonObject {
        put("id", id ?: "")
        put("name", cause.str("name") ?: error("Cause JSON needs a name"))
        put("description", cause.str("description") ?: error("Cause JSON needs a description"))
        put("comment", cause.str("comment") ?: "")
        put("categories", cause.str("categories") ?: "")
        put("indications", buildJsonArray {
            val entries = cause["indications"]?.jsonArray ?: error("Cause JSON needs an indications array")
            for (entry in entries) {
                val indication = entry.jsonObject
                val clazz = when (val type = indication.str("type") ?: "multiline") {
                    "multiline" -> BFA_MULTILINE_INDICATION
                    "line" -> BFA_LINE_INDICATION
                    else -> error("Unknown indication type '$type' (use 'multiline' or 'line')")
                }
                addJsonObject {
                    put("stapler-class", clazz)
                    put("\$class", clazz)
                    put("@class", clazz)
                    put("pattern", indication.str("pattern") ?: error("Indication JSON needs a pattern"))
                }
            }
        })
    }
    val action = if (id == null) "Create" else "Update"
    val url = if (id == null) "$bfaUrl/new/configSubmit" else "$bfaUrl/$id/configSubmit"
    println("─── $action Failure Cause ─────────────────")
    println("  ${form.str("name")}")
    val conn = fetchUrl(url, method = "POST", followRedirects = false)
    conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
    conn.doOutput = true
    // Jenkins submits its forms as one JSON parameter named `json`; Stapler reads it back the same way.
    val body = "json=" + java.net.URLEncoder.encode(form.toString(), "UTF-8")
    conn.outputStream.use { it.write(body.toByteArray()) }
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        val errorText = conn.errorStream?.bufferedReader()?.readText().orEmpty()
        Regex("""<title>(.*?)</title>""", RegexOption.DOT_MATCHES_ALL)
            .find(errorText)?.groupValues?.get(1)?.let { System.err.println("  ${unescapeHtml(it).trim()}") }
        kotlin.system.exitProcess(1)
    }
    println("  Status: $status${conn.getHeaderField("Location")?.let { " → $it" } ?: ""}")
}

// ── validate ──────────────────────────────────────────────────────────────
fun validateJenkinsfile(file: String, baseUrl: String) {
    val script = File(file).also { if (!it.isFile) error("Jenkinsfile not found: $file") }.readText()
    val server = baseUrl.trimEnd('/')
    println("─── Validate Jenkinsfile ──────────────────")
    println("  File: $file")
    println("  Server: $server")
    val conn = fetchUrl("$server/pipeline-model-converter/validateJenkinsfile", method = "POST", followRedirects = false)
    conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
    conn.doOutput = true
    conn.outputStream.use { it.write(("jenkinsfile=" + java.net.URLEncoder.encode(script, "UTF-8")).toByteArray()) }
    val status = conn.responseCode
    val stream = if (status in 200..299) conn.inputStream else conn.errorStream
    val reply = stream?.bufferedReader()?.readText()?.trim().orEmpty()
    println()
    val data = runCatching { Json.parseToJsonElement(reply).jsonObject["data"]?.jsonObject }.getOrNull()
    val valid = if (data != null) {
        // Newer Jenkins answers JSON; syntax errors still come back as HTTP 200, so the result field decides.
        val ok = data.str("result") == "success"
        if (ok) println("  ✓ Jenkinsfile is valid") else println("  ✗ Jenkinsfile has errors:")
        for (e in data["errors"]?.jsonArray.orEmpty()) println("    - ${e.jsonObject.str("error")}")
        ok
    } else {
        println(reply.ifEmpty { "(no response body)" })
        status in 200..299 && reply.contains("successfully validated", ignoreCase = true)
    }
    if (!valid) kotlin.system.exitProcess(1)
}

// ── build-info ────────────────────────────────────────────────────────────
fun showBuildInfo(ref: String) {
    val buildUrl = if (ref.startsWith("http")) ref.trimEnd('/')
        else error("Usage: $cliName build-info <job-url> or <build-url>")
    val apiUrl = "$buildUrl/api/json?tree=number,result,building,displayName,timestamp,duration,actions[parameters[name,value]],description"
    println("─── Build Info ────────────────────────────")
    val root = fetchJson(apiUrl).jsonObject
    val num = root.int("number")
    val result = buildResult(root)
    val display = root.str("displayName")
    val ts = root.long("timestamp")
    val durMs = root.long("duration")
    println("  Build: $display")
    println("  Number: $num")
    println("  Result: $result")
    println("  URL: $buildUrl")
    if (ts != null) println("  Started: ${java.time.Instant.ofEpochMilli(ts)}")
    if (durMs != null) println("  Duration: ${durMs / 1000}s")
    println()
    println("  Parameters:")
    val params = root["actions"]?.jsonArray
        ?.flatMap { it.jsonObject["parameters"]?.jsonArray ?: emptyList() }
        ?: emptyList()
    if (params.isEmpty()) {
        println("    (none)")
    } else {
        for (p in params) {
            val obj = p.jsonObject
            val name = obj.str("name") ?: continue
            val value = obj.str("value") ?: "«null»"
            println("    $name = $value")
        }
    }
    val desc = root.str("description")
    if (desc != null) println("\n  Description: $desc")
}

// ── builds ────────────────────────────────────────────────────────────────
// A build's parameters as name -> value (null and empty values dropped).
fun buildParams(build: JsonObject): Map<String, String> =
    build["actions"]?.jsonArray.orEmpty()
        .flatMap { (it as? JsonObject)?.get("parameters")?.jsonArray.orEmpty() }
        .mapNotNull { p -> p.jsonObject.let { o -> o.str("name")?.let { n -> o.str("value")?.takeIf { v -> v.isNotBlank() }?.let { n to it } } } }
        .toMap()

// The newest `scan` builds of a job, with what `buildParams`, `buildResult` and `ago` need.
fun fetchRecentBuilds(jobUrl: String, scan: Int): List<JsonObject> =
    fetchJson("$jobUrl/api/json?tree=builds[number,url,result,building,timestamp,duration,actions[parameters[name,value]]]{0,$scan}")
        .jsonObject["builds"]?.jsonArray.orEmpty().map { it.jsonObject }

// "3h ago" style age of an epoch-millis timestamp.
fun ago(epochMillis: Long?): String {
    if (epochMillis == null) return "?"
    val minutes = (System.currentTimeMillis() - epochMillis) / 60_000
    return when {
        minutes < 1 -> "just now"
        minutes < 60 -> "${minutes}m ago"
        minutes < 48 * 60 -> "${minutes / 60}h ago"
        else -> "${minutes / (24 * 60)}d ago"
    }
}

fun showBuilds(ref: String, limit: Int) {
    val jobUrl = resolveJobUrl(ref)
    val apiUrl = "$jobUrl/api/json?tree=builds[number,result,building,timestamp,duration,actions[parameters[name,value]]]"
    println("─── Recent Builds ─────────────────────────")
    println("  Job: $jobUrl")
    println()
    val root = fetchJson(apiUrl).jsonObject
    val builds = root["builds"]?.jsonArray ?: emptyList()
    if (builds.isEmpty()) {
        println("  (no builds)")
        return
    }
    for (b in builds.take(limit)) {
        val obj = b.jsonObject
        val num = obj.int("number")
        val result = buildResult(obj)
        val ts = obj.long("timestamp")
        val durMs = obj.long("duration")
        val started = ts?.let { java.time.Instant.ofEpochMilli(it).toString() } ?: "?"
        val dur = durMs?.let { "${it / 1000}s" } ?: "?"
        val params = obj["actions"]?.jsonArray
            ?.flatMap { it.jsonObject["parameters"]?.jsonArray ?: emptyList() }
            ?.mapNotNull {
                val p = it.jsonObject
                val name = p.str("name")
                val value = p.str("value")
                if (name != null && value != null && value.isNotBlank() && value != "null") "$name=$value" else null
            }?.take(4)?.joinToString(", ") ?: ""
        val paramStr = if (params.isNotBlank()) "  ($params)" else ""
        println("  #$num  $result  started=$started  duration=$dur$paramStr")
    }
}

// ── trigger (URL-based) ───────────────────────────────────────────────────
fun triggerBuild(ref: String, rawArgs: List<String>) {
    val jobUrl = if (ref.startsWith("http")) secureJenkinsUrl(ref.trimEnd('/'))
        else error("Usage: $cliName trigger <job-url> [key=value...]")
    val (args, follow) = takeFollowFlags(rawArgs)
    val cliParams = args.associate { p ->
        val eq = p.indexOf('=')
        if (eq <= 0) error("Invalid param format '$p' — use key=value")
        p.substring(0, eq) to p.substring(eq + 1)
    }
    val query = buildQuery(cliParams.toList())

    println("─── Triggering build ───────────────────────")
    println("  Job: $jobUrl")
    println("  Parameters: ${cliParams.entries.joinToString(" ") { "${it.key}=${it.value}" }}")
    println("  Sending request...")
    followQueued(requestBuild(jobUrl, query), follow)
}

// ── rebuild (URL-based) ───────────────────────────────────────────────────
fun rebuildLastFailed(ref: String, follow: FollowOptions?) {
    val jobUrl = resolveJobUrl(ref)
    val failedApiUrl = "$jobUrl/lastFailedBuild/api/json?tree=number,actions[parameters[name,value]]"
    val failed = try {
        fetchJson(failedApiUrl).jsonObject
    } catch (e: java.io.FileNotFoundException) {
        error("No failed builds for $jobUrl")
    }
    val num = failed.int("number")
    val params = failed["actions"]?.jsonArray
        ?.flatMap { it.jsonObject["parameters"]?.jsonArray ?: emptyList() }
        ?.mapNotNull { p ->
            val obj = p.jsonObject
            val name = obj.str("name") ?: return@mapNotNull null
            name to (obj.str("value") ?: "")
        } ?: emptyList()
    val query = buildQuery(params)

    println("─── Rebuilding ────────────────────────────")
    println("  Job: $jobUrl")
    println("  Rebuilding failed build #$num with same parameters:")
    if (params.isEmpty()) println("    (none)") else params.forEach { println("    ${it.first} = ${it.second}") }
    println("  Sending request...")
    followQueued(requestBuild(jobUrl, query), follow)
}

// ── abort ───────────────────────────────────────────────────────────────────
fun abortBuild(ref: String) {
    val buildUrl = if (ref.startsWith("http")) secureJenkinsUrl(ref.trimEnd('/'))
        else error("Usage: $cliName abort <build-url>")
    if (!Regex(".*/\\d+$").matches(buildUrl)) error("Not a build URL (expected .../job/<name>/<number>): $buildUrl")
    val info = fetchJson("$buildUrl/api/json?tree=number,building,result").jsonObject
    val num = info.int("number")
    println("─── Aborting build ─────────────────────────")
    println("  Build: $buildUrl")
    if (info.str("building") != "true") {
        println("  Build #$num is not running (result: ${info.str("result") ?: "?"}). Nothing to abort.")
        return
    }
    val conn = fetchUrl("$buildUrl/stop", method = "POST", followRedirects = false)
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    println("  Status: $status")
    println("  Stop requested for build #$num. Check `builds` for the final result.")
}

// ── queue ───────────────────────────────────────────────────────────────────
fun queueItemUrl(queueRef: String): String = secureJenkinsUrl(
    if (queueRef.startsWith("http")) queueRef.trimEnd('/')
    else "$jenkinsBaseUrl/queue/item/$queueRef"
)

// Polls a queue item until its build starts and returns the build URL, or null at the deadline.
// Prints why the item is still waiting whenever that changes.
fun awaitQueuedBuild(queueUrl: String, deadline: Long): String? {
    val apiUrl = "$queueUrl/api/json?tree=executable[number,url],why,cancelled"
    var reason: String? = null
    while (true) {
        val item = try {
            fetchJson(apiUrl).jsonObject
        } catch (e: java.io.FileNotFoundException) {
            // Jenkins keeps a queue item for about 5 minutes after its build starts.
            error("Queue item is gone: cancelled, or its build started a while ago. Check `$cliName builds <job>`.")
        }
        val exe = item["executable"]?.jsonObject
        val num = exe?.int("number")
        val url = exe?.str("url")
        if (num != null && url != null) {
            println("  Build #$num started: ${secureJenkinsUrl(url)}")
            return secureJenkinsUrl(url.trimEnd('/'))
        }
        if (item.str("cancelled") == "true") error("Queued build was cancelled.")
        val why = item.str("why")
        if (System.currentTimeMillis() >= deadline) {
            println("  Still queued: ${why ?: "?"}")
            return null
        }
        if (why != null && why != reason) {
            reason = why
            println("  Queued: $why")
        }
        Thread.sleep(4000)
    }
}

fun waitForQueuedBuild(queueRef: String, timeoutSec: Int) {
    val queueUrl = queueItemUrl(queueRef)
    println("─── Waiting for queued build ──────────────")
    println("  Queue: $queueUrl")
    awaitQueuedBuild(queueUrl, System.currentTimeMillis() + timeoutSec * 1000L)
        ?: error("Timed out after ${timeoutSec}s.")
}

// ── wait / --follow ───────────────────────────────────────────────────────
data class FollowOptions(val timeoutSec: Int, val streamLog: Boolean)

// Takes --follow, --log and --timeout <sec> out of a command's arguments. Returns the other arguments,
// and how to follow the build when --follow or --log was given.
fun takeFollowFlags(args: List<String>): Pair<List<String>, FollowOptions?> {
    val rest = mutableListOf<String>()
    var follow = false
    var log = false
    var timeout: Int? = null
    var i = 0
    while (i < args.size) {
        when (args[i]) {
            "--follow" -> follow = true
            "--log" -> { follow = true; log = true }
            "--timeout" -> timeout = args.getOrNull(++i)?.toIntOrNull() ?: error("--timeout needs a number of seconds")
            else -> rest += args[i]
        }
        i++
    }
    if (timeout != null && !follow) error("--timeout only applies with --follow or --log")
    return rest to if (follow) FollowOptions(timeout ?: 3600, log) else null
}

fun formatDuration(ms: Long): String {
    val s = ms / 1000
    return when {
        s < 60 -> "${s}s"
        s < 3600 -> "${s / 60}m ${s % 60}s"
        else -> "${s / 3600}h ${s % 3600 / 60}m"
    }
}

// Reads a running build's log in pieces through logText/progressiveText. Keeps the byte offset, and
// the cut-off last line until the rest of it arrives.
class LogFollower(private val buildUrl: String) {
    private var offset = 0L
    private var carry = ByteArray(0)

    fun poll(): List<String> {
        val conn = fetchUrl("$buildUrl/logText/progressiveText?start=$offset")
        val bytes = conn.inputStream.use { it.readBytes() }
        offset = conn.getHeaderField("X-Text-Size")?.toLongOrNull() ?: (offset + bytes.size)
        val all = carry + bytes
        val cut = all.lastIndexOf('\n'.code.toByte())
        if (cut < 0) {
            carry = all
            return emptyList()
        }
        carry = all.copyOfRange(cut + 1, all.size)
        return String(all, 0, cut, Charsets.UTF_8).lines()
    }

    fun rest(): List<String> =
        if (carry.isEmpty()) emptyList() else listOf(String(carry, Charsets.UTF_8)).also { carry = ByteArray(0) }
}

// Pipeline stages, read from the log so no stage-view plugin is needed. `load` steps print their
// script path the same way, so paths and .groovy names are skipped.
val stageStartLine = Regex("""^\[Pipeline\] \{ \((.+)\)$""")
val stageSkippedLine = Regex("""^Stage "(.+)" skipped due to (.+)$""")

fun stageEvent(line: String): String? {
    stageStartLine.matchEntire(line)?.let { m ->
        val name = m.groupValues[1]
        return if (name.startsWith("/") || name.endsWith(".groovy")) null else "▶ $name"
    }
    return stageSkippedLine.matchEntire(line)?.let { "skipped ${it.groupValues[1]} (${it.groupValues[2]})" }
}

fun clock(): String = java.time.LocalTime.now().withNano(0).toString()

// `wait`: a queue item or a build, followed to the end. Exits 0 for SUCCESS, 1 for any other result,
// 2 when the timeout runs out first.
fun waitFor(ref: String, opts: FollowOptions, announce: Boolean = true): Nothing {
    val deadline = if (opts.timeoutSec > 0) System.currentTimeMillis() + opts.timeoutSec * 1000L else Long.MAX_VALUE
    val isQueue = ref.all(Char::isDigit) || "/queue/item/" in ref
    val buildUrl = when {
        isQueue -> {
            val queueUrl = queueItemUrl(ref)
            if (announce) {
                println("─── Waiting for queued build ──────────────")
                println("  Queue: $queueUrl")
            } else {
                println("  Waiting for the build to start...")
            }
            awaitQueuedBuild(queueUrl, deadline) ?: run {
                println("  Timed out after ${opts.timeoutSec}s. Run `$cliName wait $queueUrl` to keep waiting.")
                kotlin.system.exitProcess(2)
            }
        }
        ref.startsWith("http") -> secureJenkinsUrl(ref.trimEnd('/'))
        else -> error("Usage: $cliName wait <build-url|queue-url|queue-id> [--log] [--timeout <sec>]")
    }
    println()
    kotlin.system.exitProcess(followBuild(buildUrl, deadline, opts))
}

// Follows a build until it finishes, printing stages as they start (or the whole log with --log),
// then the result and, when it didn't succeed, the `failures` report. Returns the exit code.
fun followBuild(buildUrl: String, deadline: Long, opts: FollowOptions): Int {
    val statusUrl = "$buildUrl/api/json?tree=number,fullDisplayName,building,result,timestamp,estimatedDuration,duration"
    var build = try {
        fetchJson(statusUrl).jsonObject
    } catch (_: java.io.FileNotFoundException) {
        error("No build at $buildUrl")
    }
    build.int("number") ?: error("Not a build URL (expected .../job/<name>/<number>): $buildUrl")

    println("─── Following build ───────────────────────")
    println("  Build: ${build.str("fullDisplayName")}")
    println("  URL: $buildUrl")
    if (build.str("building") == "true") {
        val estimate = build.long("estimatedDuration")?.takeIf { it > 0 }
        println("  Started ${ago(build.long("timestamp"))}" + (estimate?.let { ", usually takes ${formatDuration(it)}" } ?: ""))
        val log = LogFollower(buildUrl)
        // Attaching to a build that started a while ago: summarize what it already logged.
        var backlog = System.currentTimeMillis() - (build.long("timestamp") ?: 0L) > 60_000
        var lastOutput = System.currentTimeMillis()
        var errors = 0

        fun show(lines: List<String>) {
            val cleaned = lines.map(::cleanLogLine)
            if (opts.streamLog) {
                val shown = if (backlog && cleaned.size > 20) {
                    println("  (${cleaned.size - 20} earlier lines skipped, see `$cliName console $buildUrl`)")
                    cleaned.takeLast(20)
                } else cleaned
                shown.forEach(::println)
                if (shown.isNotEmpty()) lastOutput = System.currentTimeMillis()
            } else {
                val events = cleaned.mapNotNull(::stageEvent)
                if (backlog && events.isNotEmpty()) {
                    println("  Stages so far: ${events.joinToString(" → ") { it.removePrefix("▶ ") }}")
                } else {
                    events.forEach { println("  ${clock()}  $it") }
                }
                if (events.isNotEmpty()) lastOutput = System.currentTimeMillis()
            }
            backlog = false
        }

        while (true) {
            try {
                show(log.poll())
                build = fetchJson(statusUrl).jsonObject
                errors = 0
            } catch (e: java.io.IOException) {
                if (++errors >= 5) throw e
                println("  ${clock()}  request failed (${e.message}), retrying")
            }
            if (build.str("building") != "true") break
            val now = System.currentTimeMillis()
            if (now >= deadline) {
                println()
                println("  Timed out, the build is still running: $buildUrl")
                println("  Run `$cliName wait $buildUrl` to keep following it.")
                return 2
            }
            if (!opts.streamLog && now - lastOutput >= 5 * 60_000) {
                val elapsed = now - (build.long("timestamp") ?: now)
                val left = estimate?.let { (it - elapsed).takeIf { l -> l > 0 } }?.let { ", about ${formatDuration(it)} left" } ?: ""
                println("  ${clock()}  still running, ${formatDuration(elapsed)} in$left")
                lastOutput = now
            }
            Thread.sleep(if (opts.streamLog) 3000 else 10_000)
        }
        // The log can still grow a little after the build is marked finished.
        show(log.poll() + log.rest())
    }

    val result = build.str("result") ?: "?"
    println()
    println("─── Result ────────────────────────────────")
    println("  ${build.str("fullDisplayName")}: $result" + (build.long("duration")?.let { " after ${formatDuration(it)}" } ?: ""))
    if (result == "SUCCESS") {
        println("  URL: $buildUrl")
        return 0
    }
    println()
    showFailures(buildUrl, limit = 10, refresh = true)
    return 1
}

// ── artifacts ─────────────────────────────────────────────────────────────
fun showArtifacts(ref: String) {
    val buildUrl = if (ref.startsWith("http")) ref.trimEnd('/')
        else error("Usage: $cliName artifacts <build-url>")
    val apiUrl = "$buildUrl/api/json?tree=artifacts[fileName,size,relativePath]"
    println("─── Artifacts (${buildUrl}) ────────────────")
    val root = fetchJson(apiUrl).jsonObject
    val arts = root["artifacts"]?.jsonArray ?: emptyList()
    if (arts.isEmpty()) {
        println("  (none)")
        return
    }
    for (a in arts) {
        val obj = a.jsonObject
        val fileName = obj.str("fileName") ?: "?"
        val size = obj.int("size") ?: 0
        val rel = obj.str("relativePath") ?: "?"
        println("  ${"%,d".format(size)}  $rel")
    }
}

// ── plugins ───────────────────────────────────────────────────────────────
fun showPlugins(query: String?) {
    val url = "$jenkinsBaseUrl/pluginManager/api/json?depth=1&tree=plugins[shortName,version,active]"
    println("─── Installed Plugins ──────────────────────")
    val root = fetchJson(url).jsonObject
    val plugins = root["plugins"]?.jsonArray ?: emptyList()
    val wanted = query?.lowercase()
    for (p in plugins) {
        val obj = p.jsonObject
        val name = obj.str("shortName") ?: continue
        if (wanted != null && !name.lowercase().contains(wanted)) continue
        val version = obj.str("version") ?: "?"
        val active = obj.str("active") ?: "?"
        println("  $name  $version  active=$active")
    }
}

// ── groovy script execution ───────────────────────────────────────────────
fun executeGroovy(script: String, jenkinsRoot: String = jenkinsBaseUrl): String {
    val url = "${jenkinsRoot.trimEnd('/')}/scriptText"
    val conn = fetchUrl(url, method = "POST", followRedirects = false)
    conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
    conn.doOutput = true
    val body = "script=" + java.net.URLEncoder.encode(script, "UTF-8")
    conn.outputStream.use { it.write(body.toByteArray()) }
    val status = conn.responseCode
    if (status !in 200..302) {
        val err = conn.errorStream?.bufferedReader()?.readText().orEmpty()
        error("Jenkins script execution failed (HTTP $status): $err")
    }
    return conn.inputStream.bufferedReader().readText()
}

// ── credentials ───────────────────────────────────────────────────────────
fun listCredentials(query: String?) {
    val groovy = """
        import groovy.json.JsonOutput
        def creds = com.cloudbees.plugins.credentials.CredentialsProvider.lookupCredentials(
            com.cloudbees.plugins.credentials.Credentials.class,
            jenkins.model.Jenkins.instance
        )
        def list = creds.collect { c ->
            def type = "other"
            if (c in org.jenkinsci.plugins.plaincredentials.StringCredentials) type = "secret_text"
            else if (c in org.jenkinsci.plugins.plaincredentials.FileCredentials) type = "secret_file"
            else if (c in com.cloudbees.plugins.credentials.common.StandardUsernamePasswordCredentials) type = "user_pass"
            else if (c in com.cloudbees.jenkins.plugins.sshcredentials.SSHUserPrivateKey) type = "ssh_key"
            [id: c.id, description: c.description ?: "", type: type, typeName: c.class.simpleName]
        }
        println JsonOutput.toJson(list)
    """.trimIndent()

    println("─── Credentials ────────────────────────────")
    val raw = executeGroovy(groovy).trim()
    val arr = Json.parseToJsonElement(raw).jsonArray
    val wanted = query?.lowercase()
    var count = 0
    for (el in arr) {
        val obj = el.jsonObject
        val id = obj.str("id") ?: continue
        val desc = obj.str("description").orEmpty()
        val type = obj.str("type").orEmpty()
        if (wanted != null && !id.lowercase().contains(wanted) && !desc.lowercase().contains(wanted) && !type.lowercase().contains(wanted)) {
            continue
        }
        count++
        val descStr = if (desc.isNotBlank()) " — $desc" else ""
        println("  [$type] $id$descStr")
    }
    if (count == 0) {
        println("  (no matching credentials)")
    } else {
        println("\nTotal: $count")
    }
}

// ── credential (fetch/download) ───────────────────────────────────────────
fun fetchCredential(credId: String, outPathArg: String?) {
    val escapedId = credId.replace("\\", "\\\\").replace("'", "\\'")
    val groovy = """
        import groovy.json.JsonOutput
        def targetId = '$escapedId'
        def cred = com.cloudbees.plugins.credentials.CredentialsProvider.lookupCredentials(
            com.cloudbees.plugins.credentials.Credentials.class,
            jenkins.model.Jenkins.instance
        ).find { it.id == targetId }

        if (cred == null) {
            println JsonOutput.toJson([found: false, error: "Credential '" + targetId + "' not found"])
            return
        }

        def result = [
            found: true,
            id: cred.id,
            description: cred.description ?: "",
            className: cred.getClass().getName()
        ]

        if (cred in org.jenkinsci.plugins.plaincredentials.StringCredentials) {
            result.type = "secret_text"
            result.secret = cred.secret.plainText
        } else if (cred in org.jenkinsci.plugins.plaincredentials.FileCredentials) {
            result.type = "secret_file"
            result.fileName = cred.fileName
            result.base64Content = cred.content.readAllBytes().encodeBase64().toString()
        } else if (cred in com.cloudbees.plugins.credentials.common.StandardUsernamePasswordCredentials) {
            result.type = "user_pass"
            result.username = cred.username
            result.password = cred.password.plainText
        } else if (cred in com.cloudbees.jenkins.plugins.sshcredentials.SSHUserPrivateKey) {
            result.type = "ssh_key"
            result.username = cred.username
            result.passphrase = cred.passphrase?.plainText
            result.privateKey = cred.privateKeys?.join("\n")
        } else {
            result.type = "unknown"
        }

        println JsonOutput.toJson(result)
    """.trimIndent()

    val raw = executeGroovy(groovy).trim()
    val obj = Json.parseToJsonElement(raw).jsonObject
    val found = obj["found"]?.jsonPrimitive?.content == "true"
    if (!found) {
        val err = obj.str("error") ?: "Credential '$credId' not found"
        System.err.println("Error: $err")
        kotlin.system.exitProcess(1)
    }

    val type = obj.str("type") ?: "unknown"
    val desc = obj.str("description").orEmpty()
    val descStr = if (desc.isNotBlank()) " ($desc)" else ""

    when (type) {
        "secret_file" -> {
            val fileName = obj.str("fileName") ?: "$credId.bin"
            val b64 = obj.str("base64Content") ?: ""
            val bytes = Base64.getDecoder().decode(b64)
            val targetFile = if (outPathArg != null) File(outPathArg) else File(fileName)
            targetFile.writeBytes(bytes)
            println("─── Secret File: $credId$descStr ───")
            println("  Original name: $fileName")
            println("  Size: ${bytes.size} bytes")
            println("  Saved to: ${targetFile.absolutePath}")
        }
        "secret_text" -> {
            val secret = obj.str("secret").orEmpty()
            if (outPathArg != null) {
                val targetFile = File(outPathArg)
                targetFile.writeText(secret)
                println("─── Secret Text: $credId$descStr ───")
                println("  Saved to: ${targetFile.absolutePath}")
            } else {
                println(secret)
            }
        }
        "user_pass" -> {
            val username = obj.str("username").orEmpty()
            val password = obj.str("password").orEmpty()
            if (outPathArg != null) {
                val targetFile = File(outPathArg)
                targetFile.writeText("$username:$password\n")
                println("─── Username/Password: $credId$descStr ───")
                println("  Saved to: ${targetFile.absolutePath}")
            } else {
                println("Username: $username")
                println("Password: $password")
            }
        }
        "ssh_key" -> {
            val username = obj.str("username").orEmpty()
            val passphrase = obj.str("passphrase")
            val key = obj.str("privateKey").orEmpty()
            if (outPathArg != null) {
                val targetFile = File(outPathArg)
                targetFile.writeText(key)
                println("─── SSH Key: $credId$descStr ───")
                if (username.isNotBlank()) println("  User: $username")
                if (!passphrase.isNullOrBlank()) println("  Passphrase: $passphrase")
                println("  Saved to: ${targetFile.absolutePath}")
            } else {
                if (username.isNotBlank()) System.err.println("User: $username")
                if (!passphrase.isNullOrBlank()) System.err.println("Passphrase: $passphrase")
                println(key)
            }
        }
        else -> {
            System.err.println("Credential type '$type' (${obj.str("className")}) cannot be extracted automatically.")
            kotlin.system.exitProcess(1)
        }
    }
}


// ── console ───────────────────────────────────────────────────────────────
private val consoleCacheDir = File(
    System.getProperty("java.io.tmpdir"), "jenkins-console-cache"
).apply { mkdirs() }

// `file` is where the full log sits on disk, for grep. A running build's log is still growing, so it
// is written to a separate `.partial` file that is never reused.
class ConsoleLog(val text: String, val file: File, val partial: Boolean)

// Fetch the full console once and cache it on disk, keyed by build URL.
// A finished build's consoleText is immutable, so the cache is safe to reuse.
fun cachedConsole(buildUrl: String, refresh: Boolean): ConsoleLog {
    val key = buildUrl.trimEnd('/')
        .replace(Regex("[^A-Za-z0-9]"), "_")
        .trim('_')
    val cacheFile = File(consoleCacheDir, "$key.log")
    if (!refresh && cacheFile.exists() && cacheFile.length() > 0) {
        return ConsoleLog(cacheFile.readText(), cacheFile, partial = false)
    }
    val building = fetchJson("$buildUrl/api/json?tree=building").jsonObject.str("building") == "true"
    val text = fetchUrl("$buildUrl/consoleText").inputStream.bufferedReader().readText()
    val target = if (building) File(consoleCacheDir, "$key.partial.log") else cacheFile
    target.writeText(text)
    return ConsoleLog(text, target, partial = building)
}

fun showConsole(ref: String, mode: String, maxBytes: Int, refresh: Boolean) {
    val buildUrl = if (ref.startsWith("http")) ref.trimEnd('/')
        else error("Usage: $cliName console <build-url> [head|tail|range:<start>:<len>] [bytes] [--refresh]")
    println("─── Console (${buildUrl}) ──────────────────")
    val log = cachedConsole(buildUrl, refresh)
    val text = log.text
    println("  Log: ${log.file.absolutePath} (${text.length} bytes${if (log.partial) ", build still running, not cached" else ""})")

    when {
        mode.startsWith("range") -> {
            val parts = mode.removePrefix("range:").split(":")
            if (parts.size != 2) error("range mode needs range:start:len, e.g. range:0:5000")
            val start = parts[0].toIntOrNull() ?: error("range start must be a number")
            val len = parts[1].toIntOrNull() ?: error("range len must be a number")
            val from = start.coerceIn(0, text.length)
            println(text.substring(from, (from + len).coerceAtMost(text.length)))
            println("\n... (range [$from, ${from + len}) of ${text.length} bytes)")
        }
        mode == "head" -> {
            if (text.length <= maxBytes) {
                println(text)
            } else {
                // The CopyArtifact/SCM steps run first, so the head shows what the tail hides.
                println(text.take(maxBytes))
                println("\n... (truncated to first $maxBytes bytes)")
            }
        }
        else -> { // tail (default)
            if (text.length <= maxBytes) {
                println(text)
            } else {
                // Prefer the tail: failures and post steps land at the end.
                println(text.takeLast(maxBytes))
                println("\n... (truncated to last $maxBytes bytes)")
            }
        }
    }
}

// ── failures ──────────────────────────────────────────────────────────────
// A log line that points at why a build failed. Lines are matched after the timestamp and ANSI
// colors are removed. `indented` also prints the indented lines that follow (multi-line compiler
// errors, a failed test's exception). `until` prints every following line up to that pattern.
data class LogMarker(
    val label: String,
    val pattern: Regex,
    val indented: Boolean = false,
    val until: Regex? = null,
    val maxLines: Int = 1,
)

// Generic Gradle, Kotlin, javac and pipeline markers. An entry point can add its own.
val failureMarkers = mutableListOf(
    LogMarker("gradle task", Regex("""^> Task \S+ FAILED$""")),
    LogMarker("kotlin", Regex("""^e: """), indented = true, maxLines = 20),
    LogMarker("javac", Regex("""^\S+\.java:\d+: error: """), indented = true, maxLines = 5),
    LogMarker("gradle test", Regex("""^[\w.$]+ > .+ FAILED$"""), indented = true, maxLines = 4),
    LogMarker("gradle tests", Regex("""^\d+ tests? completed, \d+ failed""")),
    LogMarker("gradle", Regex("""^\* What went wrong:"""), until = Regex("""^\* Try:"""), maxLines = 25),
    LogMarker("pipeline", Regex("""^ERROR: """)),
)

// Jenkins hides console notes (links, step markers) as ESC[8m ha:<base64> ESC[0m. consoleText drops
// them, but logText/progressiveText keeps them.
private val consoleNote = Regex("""\u001B\[8mha:[^\u001B]*\u001B\[0m""")
private val logTimestamp = Regex("""^\[\d{4}-\d\d-\d\dT[\d:.]+Z] """)
private val ansiColor = Regex("""\u001B\[[0-9;]*m""")
// Compiler output names files by their absolute workspace path, which says nothing a repo path doesn't.
private val workspacePath = Regex("""(file://)?/\S*?/workspace/[^/\s]+/""")

fun cleanLogLine(line: String): String =
    line.replace(consoleNote, "").replace(logTimestamp, "").replace(ansiColor, "").replace(workspacePath, "")

// Groups of (1-based line number, text): a marker line plus the lines it pulls in.
fun findFailureLines(text: String, markers: List<LogMarker>): List<List<Pair<Int, String>>> {
    val lines = text.lines().map(::cleanLogLine)
    val groups = mutableListOf<List<Pair<Int, String>>>()
    var i = 0
    while (i < lines.size) {
        val marker = markers.firstOrNull { it.pattern.containsMatchIn(lines[i]) }
        if (marker == null) { i++; continue }
        val group = mutableListOf(i + 1 to lines[i])
        var j = i + 1
        while (j < lines.size && group.size < marker.maxLines) {
            val next = lines[j]
            val keep = when {
                marker.until != null -> !marker.until.containsMatchIn(next)
                marker.indented -> next.isNotBlank() && next[0].isWhitespace()
                else -> false
            }
            if (!keep) break
            group += j + 1 to next
            j++
        }
        // Skip what the group pulled in, plus any rest of an over-long block.
        while (marker.until != null && j < lines.size && !marker.until.containsMatchIn(lines[j]) && j - i < 200) j++
        while (marker.indented && j < lines.size && lines[j].isNotBlank() && lines[j][0].isWhitespace()) j++
        while (group.size > 1 && group.last().second.isBlank()) group.removeAt(group.lastIndex)
        groups += group
        i = j
    }
    return groups
}

fun showFailures(ref: String, limit: Int, refresh: Boolean) {
    val usage = "Usage: $cliName failures <build-url> [--limit N] [--refresh]"
    val given = if (ref.startsWith("http")) secureJenkinsUrl(ref.trimEnd('/')) else error(usage)
    val build = try {
        fetchJson("$given/api/json?tree=number,url,result,building,duration,fullDisplayName," +
            "actions[causes[shortDescription],foundFailureCauses[name,description],scanUrls,failCount,skipCount,totalCount]").jsonObject
    } catch (_: java.io.FileNotFoundException) {
        error("No build at $given")
    }
    build.int("number") ?: error("Not a build URL (expected .../job/<name>/<number>): $given")
    val buildUrl = secureJenkinsUrl(build.str("url")?.trimEnd('/') ?: given)
    val actions = build["actions"]?.jsonArray.orEmpty().mapNotNull { it as? JsonObject }

    println("─── Failures ──────────────────────────────")
    println("  Build: ${build.str("fullDisplayName")} (${buildResult(build)})")
    println("  URL: $buildUrl")
    actions.flatMap { it["causes"]?.jsonArray.orEmpty() }
        .mapNotNull { it.jsonObject.str("shortDescription") }.distinct()
        .forEach { println("  Cause: $it") }
    actions.flatMap { it["scanUrls"]?.jsonArray.orEmpty() }
        .forEach { println("  Build scan: ${it.jsonPrimitive.content}") }

    // Build Failure Analyzer: only causes that matched, the plugin may not be installed.
    val causes = actions.flatMap { it["foundFailureCauses"]?.jsonArray.orEmpty() }.map { it.jsonObject }
    for (cause in causes) {
        // Descriptions are HTML: keep link targets, drop the other tags.
        val description = cause.str("description").orEmpty()
            .replace(Regex("""<a [^>]*href="([^"]+)"[^>]*>(.*?)</a>""", RegexOption.IGNORE_CASE), "$2 ($1)")
            .replace(Regex("<[^>]+>"), "")
            .let(::unescapeHtml)
            .lines().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
        println("  Known cause: ${cause.str("name")}: $description")
    }

    // JUnit results, with the failed test names. `test-report` has the stack traces.
    val tests = actions.firstOrNull { it.containsKey("failCount") }
    if (tests != null) {
        val failed = tests.int("failCount") ?: 0
        println("  Tests: ${tests.int("totalCount") ?: 0} run, $failed failed, ${tests.int("skipCount") ?: 0} skipped")
        if (failed > 0) {
            val report = fetchJson("$buildUrl/testReport/api/json?tree=suites[cases[className,name,status,errorDetails]]").jsonObject
            val failedCases = report["suites"]?.jsonArray.orEmpty()
                .flatMap { it.jsonObject["cases"]?.jsonArray.orEmpty() }.map { it.jsonObject }
                .filter { it.str("status") == "FAILED" || it.str("status") == "REGRESSION" }
            for (c in failedCases.take(10)) {
                val detail = c.str("errorDetails")?.lines()?.firstOrNull { it.isNotBlank() }?.take(160)
                println("    ✗ ${c.str("className")}.${c.str("name")}${detail?.let { "  ($it)" } ?: ""}")
            }
            if (failedCases.size > 10) println("    … ${failedCases.size - 10} more")
            println("    Stack traces: $cliName test-report $buildUrl")
        }
    }

    // Warnings plugin quality gates, which turn a build UNSTABLE without any log error.
    val gates = try {
        fetchJson("$buildUrl/analysis/api/json").jsonObject["qualityGates"] as? JsonObject
    } catch (_: java.io.FileNotFoundException) { null }
    if (gates != null && gates.str("overallResult") !in setOf(null, "SUCCESS", "PASSED", "INACTIVE")) {
        println("  Quality gate: ${gates.str("overallResult")}")
        for (item in gates["resultItems"]?.jsonArray.orEmpty()) {
            val gate = item.jsonObject
            if (gate.str("result") == "SUCCESS") continue
            println("    ${gate.str("qualityGate")}: ${gate.str("result")} (${gate.str("value")} / threshold ${gate.str("threshold")})")
        }
        println("    Issues: $cliName warnings $buildUrl")
    }

    val log = cachedConsole(buildUrl, refresh)
    // Adjacent matches are one failure, e.g. a failed task and its compiler errors.
    val blocks = mutableListOf<MutableList<Pair<Int, String>>>()
    for (group in findFailureLines(log.text, failureMarkers)) {
        val last = blocks.lastOrNull()
        if (last != null && group.first().first == last.last().first + 1) last += group else blocks += group.toMutableList()
    }
    println("  Log: ${log.file.absolutePath} (${log.text.lines().size} lines${if (log.partial) ", build still running" else ""})")
    println()
    val shown = if (limit > 0) blocks.take(limit) else blocks
    println("─── Log matches (${blocks.size} blocks) ──────────────────")
    if (blocks.isEmpty()) println("  (no failure markers in the log)")
    val maxBlockLines = 40
    for ((index, block) in shown.withIndex()) {
        if (index > 0) println()
        for ((number, text) in block.take(maxBlockLines)) println("  %7d  %s".format(number, text.take(300)))
        if (block.size > maxBlockLines) println("           … ${block.size - maxBlockLines} more lines, up to line ${block.last().first}")
    }
    if (shown.size < blocks.size) println("\n  … ${blocks.size - shown.size} more blocks (--limit 0 for all)")
}

// ── download ──────────────────────────────────────────────────────────────
fun downloadArtifact(ref: String, relPath: String?, outPath: String?) {
    val url: String
    val out: String
    val trimmed = ref.trimEnd('/')

    if (trimmed.contains("/artifact/")) {
        // Direct artifact URL: download <artifact-url> [outPath]
        url = trimmed
        out = relPath ?: outPath ?: trimmed.substringAfterLast('/').ifBlank { "download.bin" }
        println("─── Download (artifact) ─────────────────────")
    } else if (relPath != null) {
        val lastSegment = trimmed.substringAfterLast('/')
        val isBuildUrl = lastSegment.toIntOrNull() != null
        if (isBuildUrl) {
            url = "$trimmed/artifact/${relPath.trimStart('/')}"
            out = outPath ?: relPath.substringAfterLast('/').ifBlank { "download.bin" }
            println("─── Download (build #$lastSegment) ───────────────")
        } else {
            val jobUrl = resolveJobUrl(trimmed)
            val apiUrl = "$jobUrl/api/json?tree=lastSuccessfulBuild[number],lastBuild[number]"
            val root = fetchJson(apiUrl).jsonObject
            val num = root["lastSuccessfulBuild"]?.jsonObject?.int("number")
                ?: root["lastBuild"]?.jsonObject?.int("number")
                ?: error("No builds found for $jobUrl")
            url = "$jobUrl/$num/artifact/${relPath.trimStart('/')}"
            out = outPath ?: relPath.substringAfterLast('/').ifBlank { "download.bin" }
            println("─── Download (job latest successful build #$num) ─")
        }
    } else {
        url = trimmed
        out = outPath ?: trimmed.substringAfterLast('/').let { if (it.isBlank()) "download.bin" else it }
        println("─── Download ───────────────────────────────")
    }
    println("  URL: $url")
    println("  -> $out")
    val conn = fetchUrl(url, method = "GET", followRedirects = true)
    if (conn.responseCode !in 200..302) {
        System.err.println("Error: HTTP ${conn.responseCode} — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    val outFile = File(out)
    outFile.parentFile?.mkdirs()
    conn.inputStream.use { input ->
        outFile.outputStream().use { output -> input.copyTo(output) }
    }
    println("  OK: ${outFile.length()} bytes")
}

// ── config-history ────────────────────────────────────────────────────────
fun showConfigHistory(ref: String, downloadDate: String?) {
    val jobUrl = resolveJobUrl(ref)
    val listUrl = "$jobUrl/jobConfigHistory/api/json"
    println("─── Config History ───────────────────────")
    println("  Job: $jobUrl")
    val root = fetchJson(listUrl).jsonObject
    val history = root["jobConfigHistory"]?.jsonArray ?: error("No jobConfigHistory array")
    for (entry in history) {
        val e = entry.jsonObject
        val date = e.str("date")
        val user = e.str("user")
        val op = e.str("operation")
        val marker = if (date == downloadDate) "  <-- downloading" else ""
        println("  $date  [$op]  $user$marker")
    }
    if (downloadDate != null) {
        val out = downloadDate.replace(':', '_') + ".xml"
        val url = "$jobUrl/jobConfigHistory/configOutput?type=raw&timestamp=$downloadDate"
        System.err.println("  Fetching $url ...")
        val conn = fetchUrl(url, method = "GET", followRedirects = false)
        if (conn.responseCode !in 200..302) {
            System.err.println("Error: HTTP ${conn.responseCode} — ${conn.responseMessage}")
            kotlin.system.exitProcess(1)
        }
        conn.inputStream.use { input ->
            java.io.File(out).outputStream().use { output -> input.copyTo(output) }
        }
        println("  -> $out (${File(out).length()} bytes)")
    }
}

// ── skill ─────────────────────────────────────────────────────────────────
// Agent-facing guide: how to use this CLI effectively on a Jenkins job.
fun showSkill() {
    println(
        """
        # Jenkins CLI — Agent Skill Guide

        Auth (required for server calls):
          export JENKINS_USER=<ldap-user>
          export JENKINS_TOKEN=<api-token>

        Server:
        ${pinnedJenkinsUrl?.let { "  Pinned to $it by $cliName. JENKINS_URL and `init` do not change it." }
            ?: "  Resolved in this order, with no built-in default:\n" +
                "            1. JENKINS_URL env var\n" +
                "            2. ~/.config/jenkins-cli/config (write it with `init [url]`)"}

        Host rewrites: ~/.config/jenkins-cli/host-rewrites maps retired hosts to
        live ones (`from.host = to.host` per line), so links copied from PR checks
        or Slack work as-is. A 403 on a host that redirects usually means a rule is missing.

        Job references: commands that take a job accept a full https:// URL, or
        a job NAME registered as a preset (`jobs` lists them, if any). Use the URL
        when the job is not a preset. Name-only lookup fails with "Unknown job".

        Discover:
          jobs                     List known jobs + their params (use to find names)
          build-info <job-url>     Latest build: number, result, duration, params
          build-info <job-url>/<N> A specific build's result + params
          builds <job-url> [limit] Recent builds with results (default 10)
          artifacts <build-url>    Files archived by a build (with sizes)
          console <build-url> [head|tail|range:start:len] [bytes] [--refresh]
                                   Read a build's log. First call downloads the full
                                   log to a disk cache and prints its path (`Log:`), so
                                   grep that file; later calls slice the cached copy instantly.
                                   A running build's log is fetched fresh each time, never cached.
                                   - head: CopyArtifact/SCM steps (the start of a build)
                                   - tail (default): the last steps, often only post-build noise
                                   - range:start:len: arbitrary byte slice
                                   - --refresh: re-fetch
          failures <build-url> [--limit N] [--refresh]
                                   Why a build failed, in one call. START HERE for a red or
                                   UNSTABLE build:
                                   - failed tests (names, first error line), quality gates,
                                     Build Failure Analyzer causes, build scan links
                                   - log lines with failure markers, with line numbers into the
                                     cached log: failed Gradle tasks and tests, Kotlin `e:` and
                                     javac errors (with their multi-line bodies), Gradle's
                                     `What went wrong` block, pipeline `ERROR:` lines
                                   - --limit: matches shown (default 30, 0 = all)
                                   A compile error sits mid-log, so `console tail` misses it.
          warnings <build-url>     Static analysis results for a build
          test-report <url>        Build cause, summary, failed tests
          coverage <build-url|job> [modules|files] [--filter text] [--limit N]
                                   Coverage plugin report (recordCoverage). Totals come from the
                                   REST API. The module/file breakdown is not in the REST API, so it
                                   is read through the script console (admin only, read-only script).
                                   A job ref means its last completed build; /coverage/ URLs work.
                                   - modules (default): modules by missed lines, top 20
                                   - files: files by missed lines; --filter matches module or path
                                   - --limit 0 prints every row
                                   e.g. coverage <job-url> files --filter :core

        Config management:
          get-job-config <ref>          Print a job's config.xml (stdout, headers to stderr)
          config-history <ref> [ts]     List Job Config History versions (who/when/what).
                                        Pass a timestamp to also download that config.xml.
                                        Endpoint is /jobConfigHistory (NOT /configHistory).
          update-job-config <ref> <file>  POST a full replacement config.xml
          create-job <name> <file>        Create a new job from a config.xml (write: needs approval)
          rename-job <ref> <new-name>     Rename a job in place (history kept; old URL stops working)
          validate <jenkinsfile> [url]    Check a declarative Jenkinsfile's syntax on the server
                                          (read-only; defaults to the configured server). Exit 1 on errors.
          failure-causes [filter]         List failure causes (id, name, categories)
          failure-causes get <id>         Show description and indication patterns
          failure-causes create <file>    Create from JSON: name, description, indications[{type,pattern}]
          failure-causes update <id> <file>
                                          Update an existing cause

        Triggering:
          trigger <job-url> [key=value...]   POST buildWithParameters; prints the queue URL
          rebuild <job-url>                  Rebuild the last failed build with its same parameters
          queue <queue-url-or-id> [timeout]  Poll a queue item until the build starts (default 300s)
          wait <build|queue-url|queue-id> [--timeout sec] [--log]
                                             Read-only. Follows a build until it ends: stages as they
                                             start, a progress line every 5 minutes, then the result.
                                             If it did not succeed, the `failures` report follows.
                                             Exit 0 = SUCCESS, 1 = any other result, 2 = timed out
                                             (default 3600s, 0 = no limit; the build keeps running).
                                             --log streams the whole console instead of stages. That is
                                             tens of thousands of lines for a Gradle build, so don't
                                             use it as an agent.
          --follow, --log, --timeout on trigger, rebuild, run-job and run: after triggering, wait
                                             for that build the same way. The trigger is still a
                                             write that needs approval. Ask the user before waiting
                                             on any build, even an approved trigger: they may want
                                             to check it themselves.
          abort <build-url>                  Stop a running build; refuses if it already finished
          run-job <jobName> [key=value...]   Same, but resolves params from the jobs map
          run [<jobName>]                    Interactive param prompt
          Parameter values are URL-encoded by the CLI: pass JSON (e.g. targets=["class a.b.FooTest"]) raw.

        Download:
          download <artifact-url> [outPath]                Direct artifact download
          download <job-url> <relativePath> [outPath]      Resolves the latest successful
                                                           build, then downloads its artifact

        Plugins:
          plugins [substring]    Installed plugin list (e.g. `plugins config` finds
                                 jobConfigHistory, `plugins copyartifact` finds CopyArtifact)

        Credentials:
          credentials [substring]   List credentials (id, type, description)
          credential <id> [outPath] Fetch credential value:
                                    - secret_file: saves file (to outPath or original fileName)
                                    - secret_text: prints secret text (or saves to outPath)
                                    - user_pass: prints username/password (or saves to outPath)
                                    - ssh_key: prints SSH private key (or saves to outPath)

        Common flows:
          1. Inspect latest build:  build-info <job-url>/<N>
          2. Read its log:          console <build-url> tail / head
          3. See what it shipped:   artifacts <build-url>
          4. Find why a job failed: failures <build-url>, then grep the printed Log: file for more
          5. Change a job config:   get-job-config <ref> > c.xml, edit, update-job-config <ref> c.xml
          6. Verify config history: config-history <ref>   (proves what actually changed, by whom)
          7. Re-trigger with params: trigger <job-url> tag=X channel=beta --follow
          8. Watch a running build:  ask the user first, then wait <build-url> in the background

        Notes:
          - HTTP queue/build URLs for the configured host are upgraded to HTTPS
            when the server itself is configured with https.
          - consoleText is gzipped on the wire but transparently decompressed;
            the disk cache is plain text.
          - Config writes go through the same API the UI uses; check
            config-history after an update to confirm it landed.
          - Build numbers are NOT stable references for a job's current state —
            re-resolve before acting.
        """.trimIndent()
    )
    if (extraSkill.isNotBlank()) println("\n" + extraSkill.trimIndent())
}

// Entry points call this with the script's raw arguments.
fun runCli(rawArgs: Array<String>) {
    val args = rawArgs.map(::rewriteHost).toTypedArray()
    if (args.isEmpty()) {
        printUsage()
        return
    }

    extraCommands[args[0]]?.let { command ->
        command(args.drop(1))
        return
    }

    when (args[0]) {
        "init", "configure" -> {
            initConfig(args.drop(1))
        }
        "test-report" -> {
            val url = args.getOrNull(1) ?: error("Usage: $cliName test-report <testReportUrl>")
            testReport(url)
        }
        "warnings" -> {
            val url = args.getOrNull(1) ?: error("Usage: $cliName warnings <build-url-or-origin-url>")
            showWarnings(url)
        }
        "coverage" -> {
            val usage = "Usage: $cliName coverage <build-url|job> [modules|files] [--filter text] [--limit N]"
            val ref = args.getOrNull(1) ?: error(usage)
            val rest = args.drop(2)
            val filter = rest.indexOf("--filter").takeIf { it >= 0 }?.let { rest.getOrNull(it + 1) ?: error(usage) }
            val limit = rest.indexOf("--limit").takeIf { it >= 0 }
                ?.let { rest.getOrNull(it + 1)?.toIntOrNull() ?: error(usage) } ?: 20
            val view = rest.firstOrNull { it == "modules" || it == "files" } ?: "modules"
            showCoverage(ref, view, filter, limit)
        }
        "run-job", "build" -> {
            val name = args.getOrNull(1) ?: error("Usage: $cliName run-job <jobName> [key=value...]")
            runJob(name, args.drop(2))
        }
        "run" -> {
            val (rest, follow) = takeFollowFlags(args.drop(1))
            interactiveRun(rest.firstOrNull(), follow)
        }
        "jobs" -> {
            println("Server: $jenkinsBaseUrl")
            println("Config: ${configFile.absolutePath}${if (configFile.isFile) "" else " (not created; run `init`)"}")
            println()
            if (jobs.isEmpty()) println("(no job presets; pass job URLs, e.g. `$cliName builds <job-url>`)")
            for ((name, def) in jobs) {
                println("$name  → ${def.url}")
                for (p in def.params) {
                    val required = if (p.required) "required" else "optional"
                    val default = if (p.default != null) " (default: ${p.default})" else ""
                    println("    ${p.name}: ${p.desc} [$required]$default")
                }
                println()
            }
        }
        "get-job-config", "config" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName get-job-config <jobName-or-url>")
            getJobConfig(ref)
        }
        "config-history" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName config-history <jobName-or-url> [timestamp]")
            showConfigHistory(ref, args.getOrNull(2))
        }
        "update-job-config" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName update-job-config <jobName-or-url> <config.xml>")
            val configFile = args.getOrNull(2) ?: error("Usage: $cliName update-job-config <jobName-or-url> <config.xml>")
            updateJobConfig(ref, configFile)
        }
        "create-job" -> {
            val name = args.getOrNull(1) ?: error("Usage: $cliName create-job <new-name> <config.xml>")
            val configFile = args.getOrNull(2) ?: error("Usage: $cliName create-job <new-name> <config.xml>")
            createJob(name, configFile)
        }
        "rename-job" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName rename-job <jobName-or-url> <new-name>")
            val newName = args.getOrNull(2) ?: error("Usage: $cliName rename-job <jobName-or-url> <new-name>")
            renameJob(ref, newName)
        }
        "failure-causes", "failure-cause", "bfa" -> {
            when (val sub = args.getOrNull(1)) {
                null -> failureCauses(null)
                "get" -> failureCause(
                    args.getOrNull(2) ?: error("Usage: $cliName failure-causes get <id>")
                )
                "create" -> saveFailureCause(
                    null,
                    args.getOrNull(2) ?: error("Usage: $cliName failure-causes create <cause.json>")
                )
                "update" -> saveFailureCause(
                    args.getOrNull(2) ?: error("Usage: $cliName failure-causes update <id> <cause.json>"),
                    args.getOrNull(3) ?: error("Usage: $cliName failure-causes update <id> <cause.json>")
                )
                else -> failureCauses(sub)
            }
        }
        "validate" -> {
            val file = args.getOrNull(1) ?: error("Usage: $cliName validate <jenkinsfile> [jenkins-url]")
            validateJenkinsfile(file, args.getOrNull(2) ?: jenkinsBaseUrl)
        }
        "build-info" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName build-info <job>/<buildNumber> or <build-url>")
            showBuildInfo(ref)
        }
        "builds" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName builds <jobName-or-url> [limit]")
            showBuilds(ref, args.getOrNull(2)?.toIntOrNull() ?: 10)
        }
        "trigger" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName trigger <job-url> [key=value...]")
            triggerBuild(ref, args.drop(2))
        }
        "rebuild" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName rebuild <jobName-or-url>")
            val (rest, follow) = takeFollowFlags(args.drop(2))
            if (rest.isNotEmpty()) error("Unexpected arguments: ${rest.joinToString(" ")}")
            rebuildLastFailed(ref, follow)
        }
        "abort" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName abort <build-url>")
            abortBuild(ref)
        }
        "wait" -> {
            val (rest, follow) = takeFollowFlags(args.drop(1) + "--follow")
            val ref = rest.singleOrNull()
                ?: error("Usage: $cliName wait <build-url|queue-url|queue-id> [--log] [--timeout <sec>]")
            waitFor(ref, follow!!)
        }
        "queue" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName queue <queue-url-or-id> [timeoutSec]")
            waitForQueuedBuild(ref, args.getOrNull(2)?.toIntOrNull() ?: 300)
        }
        "console" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName console <build-url> [head|tail|range:start:len] [bytes] [--refresh]")
            val modeArg = args.getOrNull(2) ?: "tail"
            val refresh = args.any { it == "--refresh" }
            val mode = if (modeArg in setOf("head", "tail") || modeArg.startsWith("range:")) modeArg else "tail"
            val maxBytes = if (mode == "tail" || mode == "head") {
                args.getOrNull(3)?.toIntOrNull() ?: 12000
            } else 12000
            showConsole(ref, mode, maxBytes, refresh)
        }
        "failures" -> {
            val rest = args.drop(1)
            val ref = rest.firstOrNull { !it.startsWith("--") }
                ?: error("Usage: $cliName failures <build-url> [--limit N] [--refresh]")
            val limit = rest.indexOf("--limit").takeIf { it >= 0 }
                ?.let { rest.getOrNull(it + 1)?.toIntOrNull() ?: error("--limit needs a number") } ?: 30
            showFailures(ref, limit, refresh = "--refresh" in rest)
        }
        "artifacts" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName artifacts <build-url>")
            showArtifacts(ref)
        }
        "plugins" -> {
            showPlugins(args.getOrNull(1))
        }
        "download" -> {
            val ref = args.getOrNull(1) ?: error("Usage: $cliName download <artifact-url> [outPath] | <job-url> <relativePath> [outPath]")
            downloadArtifact(ref, args.getOrNull(2), args.getOrNull(3))
        }
        "credentials", "creds", "list-credentials", "list-creds" -> {
            listCredentials(args.getOrNull(1))
        }
        "credential", "cred", "get-credential" -> {
            val id = args.getOrNull(1) ?: error("Usage: $cliName credential <id> [outPath]")
            fetchCredential(id, args.getOrNull(2))
        }
        "help", "--help", "-h" -> printUsage()
        "skill" -> showSkill()
        else -> {
            System.err.println("Unknown command: ${args[0]}")
            printUsage()
            kotlin.system.exitProcess(1)
        }
    }
}
