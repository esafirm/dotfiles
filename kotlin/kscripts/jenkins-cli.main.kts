#!/usr/bin/env kotlin

@file:DependsOn("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")

import kotlinx.serialization.json.*
import java.io.File
import java.net.HttpURLConnection
import java.net.URI
import java.util.Base64

// ── Config ────────────────────────────────────────────────────────────────
// Server URL resolution: JENKINS_URL env var > ~/.config/jenkins-cli/config > built-in default.
val configFile = File(
    System.getenv("XDG_CONFIG_HOME")?.takeIf { it.isNotBlank() } ?: "${System.getProperty("user.home")}/.config",
    "jenkins-cli/config"
)
val defaultJenkinsUrl = "https://android-ci.bandlabtechnologies.net"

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

val jenkinsBaseUrl = try {
    normalizeJenkinsUrl(
        System.getenv("JENKINS_URL")?.takeIf { it.isNotBlank() }
            ?: configuredJenkinsUrl()
            ?: defaultJenkinsUrl
    )
} catch (e: IllegalArgumentException) {
    error("${e.message}. Run `jenkins init` or edit ${configFile.absolutePath}")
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

val jobs = mapOf(
    "run_ui_tests" to JobDef(
        url = "$jenkinsBaseUrl/job/run_ui_tests",
        params = listOf(
            ParamDef("branch", "branch, tag or commit to test; a PR is refs/pull/<N>/merge with user=bandlab"),
            ParamDef("user", "GitHub account whose bandlab-android fork holds the branch (job default: bandlab)", required = false),
            ParamDef("backend", "ftl or marathon; empty uses the job's UI_TEST_BACKEND_DEFAULT", required = false),
            ParamDef("testApi", "build variant to test: prod or stage (job default: prod)", required = false),
            ParamDef("targets", """JSON array of test targets, e.g. ["class com.example.FooTest"]; the job default excludes LargeTest""", required = false),
            ParamDef("devices", """device JSON, e.g. [ {"model": "MediumPhone.arm", "version": "36"} ]""", required = false),
            ParamDef("shardTimeout", "FTL shard timeout, e.g. 30m", required = false),
            ParamDef("filterComposition", "UNION or INTERSECTION across target groups", required = false),
            ParamDef("prId", "PR number, links statuses to the pull request", required = false),
            ParamDef("extraGradleFlags", "Gradle flags for the APK build, e.g. --rerun-tasks", required = false),
        )
    ),
    "wrong-installation-tests" to JobDef(
        url = "$jenkinsBaseUrl/job/wrong-installation-tests",
        params = listOf(
            ParamDef("sha1", "ref in bandlab/bandlab-android, e.g. origin/master or origin/pr/<N>/head", default = "origin/master", required = false),
        )
    ),
    "wrong-installation-tests-broken-engine" to JobDef(
        url = "$jenkinsBaseUrl/job/wrong-installation-tests-broken-engine",
        params = listOf(
            ParamDef("sha1", "ref in bandlab/bandlab-android, e.g. origin/pr/<N>/head; runs only the broken-engine test, no notifications", default = "origin/master", required = false),
        )
    ),
    "unit_test_coverage" to JobDef(
        url = "$jenkinsBaseUrl/job/unit_test_coverage",
        params = listOf(
            ParamDef("ref", "branch, tag, full commit SHA, or pr/<N>/head, measured as is (no master merge)", default = "master", required = false),
            ParamDef("user", "GitHub account whose bandlab-android fork holds the ref", default = "bandlab", required = false),
            ParamDef("extraGradleFlags", "Gradle flags, e.g. --rerun-tasks to rerun every unit test", required = false),
        )
    ),
)

data class ParamDef(val name: String, val desc: String, val default: String? = null, val required: Boolean = true)
data class JobDef(val url: String, val params: List<ParamDef>)

// ── Help ──────────────────────────────────────────────────────────────────
fun printUsage() {
    println(
        """
        Usage: jenkins-cli.main.kts <command> [args]

        Commands:
          init [jenkinsUrl]                    Save the server URL to ~/.config/jenkins-cli/config
          test-report <buildOrTestReportUrl>   Show build cause, summary, and failed tests
          run-job <jobName> [key=value...]     Trigger a build non-interactively
          run [<jobName>]                      Interactive mode — pick or enter params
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
          trigger <job-url> [key=value...]     Trigger a build by URL (for jobs not in `jobs` map)
          rebuild <name-or-url>                Rebuild last failed build with its same parameters
          queue <queue-url-or-id> [timeout]    Wait until a queued item starts; prints build URL (default 300s)
          abort <build-url>                    Stop a running build (no-op if it already finished)
          console <build-url> [head|tail|range:start:len] [bytes] [--refresh]
                                               Read a build's console log (tail by default, 12k bytes)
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
          jenkins-cli.main.kts init https://jenkins.example.com
          jenkins-cli.main.kts test-report $jenkinsBaseUrl/job/run_ui_tests/9299
          jenkins-cli.main.kts run-job run_ui_tests branch=feature/test-test 'targets=["class com.example.FooTest"]'
          jenkins-cli.main.kts warnings $jenkinsBaseUrl/job/build_android_pull_requests/87431/
          jenkins-cli.main.kts warnings $jenkinsBaseUrl/job/build_android_pull_requests/87431/analysis/origin.-1125574399/
        """.trimIndent()
    )
}

// ── init ──────────────────────────────────────────────────────────────────
fun initConfig(args: List<String>) {
    val existing = configuredJenkinsUrl()
    val input = args.firstOrNull()?.takeIf { it.isNotBlank() } ?: run {
        print("Jenkins URL [${existing ?: defaultJenkinsUrl}]: ")
        readLine()?.trim()?.takeIf { it.isNotEmpty() }
    }
    val url = normalizeJenkinsUrl(input ?: existing ?: defaultJenkinsUrl)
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
fun runJob(jobName: String, args: List<String>) {
    val def = jobs[jobName] ?: error("Unknown job '$jobName'. Available: ${jobs.keys.joinToString(", ")}")
    val cliParams = args.associate { p ->
        val eq = p.indexOf('=')
        if (eq <= 0) error("Invalid param format '$p' — use key=value")
        p.substring(0, eq) to p.substring(eq + 1)
    }
    val resolved = def.params.map { p ->
        val value = cliParams[p.name] ?: p.default ?: if (p.required) error("Missing required parameter: ${p.name}=<value>") else null
        value?.let { p.name to it }
    }.filterNotNull()
    runJobInternal(jobName, def, resolved)
}

// ── run (interactive) ─────────────────────────────────────────────────────
fun interactiveRun(jobName: String?) {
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
    runJobInternal(selectedName, def, resolved)
}

fun runJobInternal(jobName: String, def: JobDef, resolved: List<Pair<String, String>>) {
    val jobUrl = secureJenkinsUrl(def.url.trimEnd('/'))
    val buildUrl = "${jobUrl}/buildWithParameters"
    val query = buildQuery(resolved)

    println("─── Triggering build ───────────────────────")
    println("  Job: $jobName ($jobUrl)")
    println("  Parameters: ${resolved.joinToString(" ") { "${it.first}=${it.second}" }}")
    println("  Sending request...")

    val conn = fetchUrl("$buildUrl?$query", method = "POST", followRedirects = false)
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }

    val location = conn.getHeaderField("Location")
    val queueUrl = location?.let { loc ->
        val jenkinsRoot = jobUrl.substringBefore("/job/")
        secureJenkinsUrl(if (loc.startsWith("http")) loc else "$jenkinsRoot$loc")
    }
    println("  Status: $status")
    if (queueUrl != null) println("  Queue: $queueUrl")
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
        CoverageRow(cols[0].removePrefix("Kover Gradle Plugin XML report for "), cols[1], cols[2].toInt(), cols[3].toInt())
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
            else error("Unknown job '$ref'. Available: ${jobs.keys.joinToString(", ")}")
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
val bfaUrl = "$jenkinsBaseUrl/failure-cause-management"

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
        else error("Usage: jenkins-cli.main.kts build-info <job-url> or <build-url>")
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
fun triggerBuild(ref: String, args: List<String>) {
    val jobUrl = if (ref.startsWith("http")) secureJenkinsUrl(ref.trimEnd('/'))
        else error("Usage: jenkins-cli.main.kts trigger <job-url> [key=value...]")
    val buildUrl = "$jobUrl/buildWithParameters"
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

    val conn = fetchUrl("$buildUrl?$query", method = "POST", followRedirects = false)
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    val location = conn.getHeaderField("Location")
    println("  Status: $status")
    if (location != null) println("  Queue: ${secureJenkinsUrl(location)}")
}

// ── rebuild (URL-based) ───────────────────────────────────────────────────
fun rebuildLastFailed(ref: String) {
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

    val conn = fetchUrl("$jobUrl/buildWithParameters?$query", method = "POST", followRedirects = false)
    val status = conn.responseCode
    if (status !in 200..302) {
        System.err.println("Error: HTTP $status — ${conn.responseMessage}")
        kotlin.system.exitProcess(1)
    }
    val location = conn.getHeaderField("Location")
    println("  Status: $status")
    if (location != null) println("  Queue: ${secureJenkinsUrl(location)}")
}

// ── abort ───────────────────────────────────────────────────────────────────
fun abortBuild(ref: String) {
    val buildUrl = if (ref.startsWith("http")) secureJenkinsUrl(ref.trimEnd('/'))
        else error("Usage: jenkins-cli.main.kts abort <build-url>")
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
fun waitForQueuedBuild(queueRef: String, timeoutSec: Int) {
    val queueUrl = secureJenkinsUrl(
        if (queueRef.startsWith("http")) queueRef.trimEnd('/')
        else "$jenkinsBaseUrl/queue/item/$queueRef"
    )
    val apiUrl = "$queueUrl/api/json?tree=executable[number,url],why,cancelled"
    println("─── Waiting for queued build ──────────────")
    println("  Queue: $queueUrl")
    val deadline = System.currentTimeMillis() + timeoutSec * 1000L
    var reason: String? = null
    while (true) {
        val item = try {
            fetchJson(apiUrl).jsonObject
        } catch (e: java.io.FileNotFoundException) {
            error("Queue item is gone — cancelled or already started. Check `jenkins builds <job>`.")
        }
        val exe = item["executable"]?.jsonObject
        val num = exe?.int("number")
        val url = exe?.str("url")
        if (num != null && url != null) {
            println("  Build #$num started: ${secureJenkinsUrl(url)}")
            return
        }
        if (item.str("cancelled") == "true") error("Queued build was cancelled.")
        if (System.currentTimeMillis() >= deadline) error("Timed out after ${timeoutSec}s. Still queued: ${item.str("why") ?: "?"}")
        val why = item.str("why")
        if (why != null && why != reason) {
            reason = why
            println("  Queued: $why")
        }
        Thread.sleep(4000)
    }
}

// ── artifacts ─────────────────────────────────────────────────────────────
fun showArtifacts(ref: String) {
    val buildUrl = if (ref.startsWith("http")) ref.trimEnd('/')
        else error("Usage: jenkins-cli.main.kts artifacts <build-url>")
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

// Fetch the full console once and cache it on disk, keyed by build URL.
// A finished build's consoleText is immutable, so the cache is safe to reuse.
private fun cachedConsole(buildUrl: String, refresh: Boolean): String {
    val key = buildUrl.trimEnd('/')
        .replace(Regex("[^A-Za-z0-9]"), "_")
        .trim('_')
    val cacheFile = File(consoleCacheDir, "$key.log")
    if (!refresh && cacheFile.exists() && cacheFile.length() > 0) {
        return cacheFile.readText()
    }
    val text = fetchUrl("$buildUrl/consoleText").inputStream.bufferedReader().readText()
    cacheFile.writeText(text)
    println("  (cached ${text.length} bytes -> ${cacheFile.name})")
    return text
}

fun showConsole(ref: String, mode: String, maxBytes: Int, refresh: Boolean) {
    val buildUrl = if (ref.startsWith("http")) ref.trimEnd('/')
        else error("Usage: jenkins-cli.main.kts console <build-url> [head|tail|range:<start>:<len>] [bytes] [--refresh]")
    println("─── Console (${buildUrl}) ──────────────────")
    val text = cachedConsole(buildUrl, refresh)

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
                // Prefer the tail: the interesting steps (baseline profile) run late.
                println(text.takeLast(maxBytes))
                println("\n... (truncated to last $maxBytes bytes)")
            }
        }
    }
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
          Defaults to $jenkinsBaseUrl, resolved from (in order):
            1. JENKINS_URL env var
            2. ~/.config/jenkins-cli/config (write it with `init [url]`)
            3. built-in default

        Host rewrites: ~/.config/jenkins-cli/host-rewrites maps retired hosts to
        live ones (`from.host = to.host` per line), so links copied from PR checks
        or Slack work as-is. A 403 on a host that redirects usually means a rule is missing.

        Job references: every command accepts either a job NAME from the
        `jobs` map below or a full https:// URL. Use the URL when the job is
        not in the map — name-only lookup fails with "Unknown job".

        Discover:
          jobs                     List known jobs + their params (use to find names)
          build-info <job-url>     Latest build: number, result, duration, params
          build-info <job-url>/<N> A specific build's result + params
          builds <job-url> [limit] Recent builds with results (default 10)
          artifacts <build-url>    Files archived by a build (with sizes)
          console <build-url> [head|tail|range:start:len] [bytes] [--refresh]
                                   Read a build's log. First call downloads the full
                                   log to a disk cache under the JVM tmp dir (jenkins-console-cache);
                                   later calls slice the cached copy instantly.
                                   - head: CopyArtifact/SCM steps (the start of a build)
                                   - tail (default): failure messages near the end
                                   - range:start:len: arbitrary byte slice
                                   - --refresh: re-fetch (use for in-progress builds)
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
                                   e.g. coverage unit_test_coverage files --filter :audio:controller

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
          4. Find why a job failed: console <build-url> tail 3000, then grep the output
          5. Change a job config:   get-job-config <ref> > c.xml, edit, update-job-config <ref> c.xml
          6. Verify config history: config-history <ref>   (proves what actually changed, by whom)
          7. Re-trigger with params: trigger <job-url> tag=X channel=beta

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
}

fun main(args: Array<String>) {
    if (args.isEmpty()) {
        printUsage()
        return
    }

    when (args[0]) {
        "init", "configure" -> {
            initConfig(args.drop(1))
        }
        "test-report" -> {
            val url = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts test-report <testReportUrl>")
            testReport(url)
        }
        "warnings" -> {
            val url = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts warnings <build-url-or-origin-url>")
            showWarnings(url)
        }
        "coverage" -> {
            val usage = "Usage: jenkins-cli.main.kts coverage <build-url|job> [modules|files] [--filter text] [--limit N]"
            val ref = args.getOrNull(1) ?: error(usage)
            val rest = args.drop(2)
            val filter = rest.indexOf("--filter").takeIf { it >= 0 }?.let { rest.getOrNull(it + 1) ?: error(usage) }
            val limit = rest.indexOf("--limit").takeIf { it >= 0 }
                ?.let { rest.getOrNull(it + 1)?.toIntOrNull() ?: error(usage) } ?: 20
            val view = rest.firstOrNull { it == "modules" || it == "files" } ?: "modules"
            showCoverage(ref, view, filter, limit)
        }
        "run-job", "build" -> {
            val name = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts run-job <jobName> [key=value...]")
            runJob(name, args.drop(2))
        }
        "run" -> {
            interactiveRun(args.getOrNull(1))
        }
        "jobs" -> {
            println("Server: $jenkinsBaseUrl")
            println("Config: ${configFile.absolutePath}${if (configFile.isFile) "" else " (not created; run `init`)"}")
            println()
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
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts get-job-config <jobName-or-url>")
            getJobConfig(ref)
        }
        "config-history" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts config-history <jobName-or-url> [timestamp]")
            showConfigHistory(ref, args.getOrNull(2))
        }
        "update-job-config" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts update-job-config <jobName-or-url> <config.xml>")
            val configFile = args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts update-job-config <jobName-or-url> <config.xml>")
            updateJobConfig(ref, configFile)
        }
        "create-job" -> {
            val name = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts create-job <new-name> <config.xml>")
            val configFile = args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts create-job <new-name> <config.xml>")
            createJob(name, configFile)
        }
        "rename-job" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts rename-job <jobName-or-url> <new-name>")
            val newName = args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts rename-job <jobName-or-url> <new-name>")
            renameJob(ref, newName)
        }
        "failure-causes", "failure-cause", "bfa" -> {
            when (val sub = args.getOrNull(1)) {
                null -> failureCauses(null)
                "get" -> failureCause(
                    args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts failure-causes get <id>")
                )
                "create" -> saveFailureCause(
                    null,
                    args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts failure-causes create <cause.json>")
                )
                "update" -> saveFailureCause(
                    args.getOrNull(2) ?: error("Usage: jenkins-cli.main.kts failure-causes update <id> <cause.json>"),
                    args.getOrNull(3) ?: error("Usage: jenkins-cli.main.kts failure-causes update <id> <cause.json>")
                )
                else -> failureCauses(sub)
            }
        }
        "validate" -> {
            val file = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts validate <jenkinsfile> [jenkins-url]")
            validateJenkinsfile(file, args.getOrNull(2) ?: jenkinsBaseUrl)
        }
        "build-info" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts build-info <job>/<buildNumber> or <build-url>")
            showBuildInfo(ref)
        }
        "builds" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts builds <jobName-or-url> [limit]")
            showBuilds(ref, args.getOrNull(2)?.toIntOrNull() ?: 10)
        }
        "trigger" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts trigger <job-url> [key=value...]")
            triggerBuild(ref, args.drop(2))
        }
        "rebuild" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts rebuild <jobName-or-url>")
            rebuildLastFailed(ref)
        }
        "abort" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts abort <build-url>")
            abortBuild(ref)
        }
        "queue" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts queue <queue-url-or-id> [timeoutSec]")
            waitForQueuedBuild(ref, args.getOrNull(2)?.toIntOrNull() ?: 300)
        }
        "console" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts console <build-url> [head|tail|range:start:len] [bytes] [--refresh]")
            val modeArg = args.getOrNull(2) ?: "tail"
            val refresh = args.any { it == "--refresh" }
            val mode = if (modeArg in setOf("head", "tail") || modeArg.startsWith("range:")) modeArg else "tail"
            val maxBytes = if (mode == "tail" || mode == "head") {
                args.getOrNull(3)?.toIntOrNull() ?: 12000
            } else 12000
            showConsole(ref, mode, maxBytes, refresh)
        }
        "artifacts" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts artifacts <build-url>")
            showArtifacts(ref)
        }
        "plugins" -> {
            showPlugins(args.getOrNull(1))
        }
        "download" -> {
            val ref = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts download <artifact-url> [outPath] | <job-url> <relativePath> [outPath]")
            downloadArtifact(ref, args.getOrNull(2), args.getOrNull(3))
        }
        "credentials", "creds", "list-credentials", "list-creds" -> {
            listCredentials(args.getOrNull(1))
        }
        "credential", "cred", "get-credential" -> {
            val id = args.getOrNull(1) ?: error("Usage: jenkins-cli.main.kts credential <id> [outPath]")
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

main(args.map(::rewriteHost).toTypedArray())
