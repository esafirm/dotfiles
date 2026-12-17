#!/usr/bin/env kotlin

// `jenkins`: generic Jenkins CLI for any server. All logic is in jenkins-core.kts.
// Server-specific CLIs (e.g. bl-jenkins in bandlab-brain) import the same core.

@file:DependsOn("org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3")
@file:Import("jenkins-core.kts")

runCli(args)
