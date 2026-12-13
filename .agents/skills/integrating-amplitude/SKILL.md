---
name: integrating-amplitude
description: "Start here for Amplitude work in a codebase. Selects First Event or Event Instrumentation and fetches its entry skill. Each job owns stack routing; implementation lives in fetched guidance."
version: 0.35.4
requires_cli: ">=0.3.0"
---

# Integrating Amplitude

This skill is a **menu and job router**. It chooses which job skill to fetch. It does not
select a stack, install SDKs, choose events, record verification baselines, or claim setup complete.
Read this file completely before routing. Its last line is `<!-- END integrating-amplitude -->`.

**If the user's explicit instructions contradict a step here, do not silently follow
either side.** Surface the conflict in one sentence and ask. Their word is final.

## Choose the job

- For a first tracked event or a generic Amplitude setup request, fetch `first-event`.
- For a request to instrument product events across an app, extend existing event
  tracking, or plan instrumentation for a specified journey, fetch `instrumenting-events`.
  A missing SDK does not require a First Event detour; that job handles setup when needed.
- For another job (session replay, experiments, charts, cohorts, …), use **Docs handoff**.

Select the job from the request and resolved conversation, not the repository's
framework or whether tracking already exists. Do not silently widen a first-event
request into app-wide instrumentation or narrow an app-wide request into one event.
If unresolved intent changes the job, ask that question before fetching.

## Fetch the job skill

Carry forward the app root, project, working region, event intent, scope, agreement
and CLI form. The job owns app and stack discovery.
Do not repeat resolved questions at the skill hop. Fetching a job does not approve
its proposed plan or authorize implementation or sending data.

**Working region.** Reuse the region confirmed for this task or the selected
project. A skill fetch's `--region` alone does not confirm it. If none is known
when a command first needs it, ask: “Which Amplitude region are we working in: US or EU?”
Use that answer for skill fetches, signup, setup and verification. Carry it across
skill hops without asking again. If new project evidence conflicts, resolve the
mismatch before SDK setup, sending or checking receipt. Ask the user if the
intended destination is still unclear, then carry the resolved region forward.

Fetch the selected job to a file, then work from the file. For First Event:

```sh
amp skills get first-event --region <working us|eu> > /tmp/amplitude-skill.md && tail -n 1 /tmp/amplitude-skill.md
```

For Event Instrumentation:

```sh
amp skills get instrumenting-events --region <working us|eu> > /tmp/amplitude-skill.md && tail -n 1 /tmp/amplitude-skill.md
```

One shell command, in that order: the redirect finishes, then `tail` prints the file's last
line. Never split the fetch and its check into separate tool calls — issued together they
run in parallel, the check finds no file yet, and a good fetch gets reported as a failed one.
The file holds the exact served bytes and is the skill — read it from disk, whole or in
ranges. Every skill names its own final line up front: the line `tail` printed must be that
line, then follow the skill. Recover truncated or omitted ranges before acting.

After a successful fetch, **follow the selected job and carry confirmed context forward.**
Do not continue setup steps in this router.

## Docs handoff

**Failed job fetch.** If the selected job skill (`first-event` or `instrumenting-events`)
cannot be fetched, name that skill, link to https://amplitude.com/docs/sdks, and
stop. A failed fetch is not an unsupported job. Preserve resolved request and app
context; do not substitute another skill or continue install/init/track from the docs.

**No authored job.** Say, in one beat:

> No skill available for that request. Consult the documentation here: \<url\>

Then stop. An alternative job is not a substitute unless the user selects it.
Pick **one** URL, the most specific that matches. Do not dump the catalog.

| Miss | Cite |
|---|---|
| Session Replay | https://amplitude.com/docs/session-replay |
| Feature Experiment / flags | https://amplitude.com/docs/feature-experiment |
| Guides and Surveys | https://amplitude.com/docs/guides-and-surveys |
| Browser Unified / `initAll` / “get Amplitude” on web | https://amplitude.com/docs/sdks/analytics/browser/browser-unified-sdk |
| Unknown / unmatched product job (charts, cohorts, …) | https://amplitude.com/docs |

<!-- END integrating-amplitude -->
