// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

import com.android.tools.r8.ArchiveClassFileProvider
import com.android.tools.r8.CompilationFailedException
import com.android.tools.r8.D8
import com.android.tools.r8.D8Command
import com.android.tools.r8.JdkClassFileProvider
import com.android.tools.r8.OutputMode
import java.io.File
import java.nio.file.Path
import kotlin.system.exitProcess

/**
 * Runs d8 over each fixture's compiled golden, in one JVM: starting a JVM and opening the JDK per fixture takes
 * most of the time otherwise. Each fixture is still its own d8 run, because the goldens share class names.
 *
 * Arguments: the min API, the JDK used as d8's library, the output directory, the compile classpath, then
 * `<fixture>=<classes directory>` for each fixture. Every fixture runs, also after one is rejected.
 */
fun main(args: Array<String>) {
    val (minApi, jdk, output, classpath) = args
    val library = JdkClassFileProvider.fromJdkHome(Path.of(jdk))
    val dependencies = classpath.split(File.pathSeparator).filter { it.isNotEmpty() }
        .map { ArchiveClassFileProvider(Path.of(it)) }
    var rejected = false
    for (fixture in args.drop(4)) {
        val (name, classesDir) = fixture.split("=", limit = 2)
        val classes = File(classesDir).walk().filter { it.extension == "class" }.map { it.toPath() }.sorted().toList()
        val dexDir = File(output, name).apply { mkdirs() }
        val command = D8Command.builder()
            .setMinApiLevel(minApi.toInt())
            .setOutput(dexDir.toPath(), OutputMode.DexIndexed)
            .addLibraryResourceProvider(library)
            .addProgramFiles(classes)
        dependencies.forEach { command.addClasspathResourceProvider(it) }
        try {
            D8.run(command.build())
        } catch (_: CompilationFailedException) {
            // d8 has printed the reason. scripts/compile-fixture-goldens.sh counts these lines.
            System.err.println("d8 rejected fixture golden: $name")
            rejected = true
        }
    }
    if (rejected) exitProcess(1)
}
