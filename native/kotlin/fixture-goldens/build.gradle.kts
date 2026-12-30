// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

// Compiles every codegen fixture's Kotlin golden against the in-repo runtime, and runs the
// round-trip tests of the fixtures that have them.
//
// The golden-file tests (`:codegen:test`) only compare text, so a golden that doesn't
// compile still passes them. This module gives each fixture's `kotlin/` directory its own
// source set, so each golden is a separate compilation unit with only the runtime (JVM
// variant) on its classpath. The goldens all use the same package and type names
// (`com.example.app.Api`, `Servers`, ...), so they can't share one source set.
//
// No opt-ins or compiler flags are added: a golden must compile the way a customer's
// generated client does. Warnings are advisory; only errors fail the build.
//
// Compiling isn't enough for Android: kotlinc accepts names the dex format can't hold below
// API 30 (an enum constant or class named `C#`, `1 week`, `18+`), and an app only finds out
// when d8 rejects it (`Field name 'C#' cannot be represented in dex format`). So each fixture's
// compiled classes are also run through d8 at the runtime's minSdk (23), one d8 run per
// fixture: `./gradlew :fixture-goldens:dexFixtureGoldens --continue`.
//
// Run through `scripts/compile-fixture-goldens.sh` (which compiles and dexes, and summarizes
// per fixture), or directly: `./gradlew :fixture-goldens:compileFixtureGoldens --continue`.
// `-PfixtureGoldensDir=<dir>` points it at another fixtures directory (used by the
// script's test). settings.gradle.kts includes this module only when that directory
// exists, so a checkout without the fixtures still builds and publishes the SDK.
//
// A fixture `NN-name` may have round-trip tests in `round-trips/NN-name/`: a source set of its
// own, compiled against that fixture's golden only, that decodes and encodes real wire JSON
// through the generated types (text comparison can't show that a serializer reads the wire
// format). Run them with `./gradlew :fixture-goldens:roundTripFixtureGoldens`.
plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlinx.serialization)
}

val fixturesDir: File = (findProperty("fixtureGoldensDir") as String?)
    ?.let { file(it) }
    ?: file("../../codegen-fixtures")

// One source set per fixture that has a Kotlin golden. `01-primitives` -> `fixture01Primitives`.
val fixtures: List<Pair<String, File>> = (fixturesDir.listFiles() ?: emptyArray())
    .filter { it.isDirectory && it.resolve("kotlin").isDirectory }
    .sortedBy { it.name }
    .map { dir ->
        val suffix = dir.name.split(Regex("[^A-Za-z0-9]+")).filter { it.isNotEmpty() }
            .joinToString("") { it.replaceFirstChar(Char::uppercaseChar) }
        "fixture$suffix" to dir
    }

// Compile-only stand-ins for the native packages a fixture declares (`x-blocks-native-packages`),
// so a golden that imports a bound type still compiles: `stubs/<fixture>/` joins that fixture's
// source set. They expose only the `blocks-transferable-v1` factories the generated client calls.
val stubsDir: File = file("stubs")

val compileTasks = fixtures.map { (name, fixtureDir) ->
    val stubs = stubsDir.resolve(fixtureDir.name)
    val sourceSet = sourceSets.create(name) {
        java.setSrcDirs(emptyList<File>())
        kotlin.setSrcDirs(listOfNotNull(fixtureDir.resolve("kotlin"), stubs.takeIf { it.isDirectory }))
        resources.setSrcDirs(emptyList<File>())
    }
    dependencies.add(sourceSet.implementationConfigurationName, project(":runtime"))
    sourceSet.getCompileTaskName("kotlin")
}

// d8 runs standalone, from the r8 artifact (no Android SDK needed), with the JDK as its library.
// `dexer/` holds the small program that runs it once per fixture, all in one JVM.
val dexer: SourceSet = sourceSets.create("dexer") {
    java.setSrcDirs(emptyList<File>())
    kotlin.setSrcDirs(listOf(file("dexer")))
    resources.setSrcDirs(emptyList<File>())
}
dependencies.add(dexer.implementationConfigurationName, libs.r8)

// The runtime's Android `minSdk` (runtime/build.gradle.kts): the oldest API a customer's app
// dexes its generated client for.
val dexMinApi = 23

tasks.register<JavaExec>("dexFixtureGoldens") {
    description = "Dexes every codegen fixture's compiled Kotlin golden with d8 at the runtime's minSdk, one run per fixture"
    group = "verification"
    // Locals, so the task captures no script object (configuration cache).
    val minApi = dexMinApi
    val libJdk = providers.systemProperty("java.home").get()
    val outputDir = layout.buildDirectory.dir("dex")
    val goldens = fixtures.map { (name, dir) -> dir.name to sourceSets.getByName(name).output.classesDirs }
    // Every fixture has the same dependencies: the runtime.
    val goldenClasspath = files(fixtures.take(1).map { (name, _) -> sourceSets.getByName(name).compileClasspath })
    goldens.forEach { (_, classes) -> inputs.files(classes) }
    inputs.files(goldenClasspath).withPropertyName("goldenClasspath")
    outputs.dir(outputDir).withPropertyName("dex")
    classpath = dexer.runtimeClasspath
    mainClass.set("DexFixtureGoldensKt")
    argumentProviders.add(
        CommandLineArgumentProvider {
            listOf("$minApi", libJdk, outputDir.get().asFile.path, goldenClasspath.filter { it.exists() }.asPath) +
                goldens.flatMap { (fixture, classes) -> classes.filter { it.exists() }.map { "$fixture=${it.path}" } }
        },
    )
    doFirst {
        outputDir.get().asFile.apply { deleteRecursively(); mkdirs() }
    }
    val count = fixtures.size
    doLast {
        println("Dexed $count Kotlin fixture golden(s) at min API $minApi")
    }
}

tasks.register("compileFixtureGoldens") {
    description = "Compiles every codegen fixture's Kotlin golden against the runtime, one compilation per fixture"
    group = "verification"
    dependsOn(compileTasks)
    val count = fixtures.size
    val dir = fixturesDir.path
    doFirst {
        require(count > 0) { "no */kotlin/ goldens under $dir" }
    }
    doLast {
        println("Compiled $count Kotlin fixture golden(s) from $dir")
    }
}

// Round-trip tests: one source set and Test task per fixture with a `round-trips/<fixture>/` directory.
val roundTripsDir: File = file("round-trips")
val roundTripTasks = fixtures.mapNotNull { (name, fixtureDir) ->
    val testsDir = roundTripsDir.resolve(fixtureDir.name)
    if (!testsDir.isDirectory) return@mapNotNull null
    val golden = sourceSets.getByName(name)
    val roundTrip = sourceSets.create("${name}RoundTrip") {
        java.setSrcDirs(emptyList<File>())
        kotlin.setSrcDirs(listOf(testsDir))
        resources.setSrcDirs(emptyList<File>())
        compileClasspath += golden.output
        runtimeClasspath += golden.output
    }
    dependencies.add(roundTrip.implementationConfigurationName, project(":runtime"))
    dependencies.add(roundTrip.implementationConfigurationName, libs.kotest.runner.junit5)
    dependencies.add(roundTrip.implementationConfigurationName, libs.kotest.assertions.core)
    dependencies.add(roundTrip.implementationConfigurationName, libs.kotlinx.coroutines.test)
    tasks.register<Test>("${name}RoundTrip") {
        description = "Round-trips wire JSON through the ${fixtureDir.name} golden"
        group = "verification"
        testClassesDirs = roundTrip.output.classesDirs
        classpath = roundTrip.runtimeClasspath
        useJUnitPlatform()
    }
}

tasks.register("roundTripFixtureGoldens") {
    description = "Runs every fixture's round-trip tests against its Kotlin golden (JVM)"
    group = "verification"
    dependsOn(roundTripTasks)
}
