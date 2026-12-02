// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

package com.aws.blocks.kotlin

import com.aws.blocks.kotlin.builder.CodegenModelBuilder
import com.aws.blocks.kotlin.generator.KotlinCodeGenerator
import com.aws.blocks.kotlin.parser.OpenRpcParser
import io.kotest.core.spec.style.FunSpec
import io.kotest.matchers.shouldBe
import io.kotest.matchers.string.shouldContain
import io.kotest.matchers.string.shouldNotContain

/** A method whose one parameter is a string enum of [values]. */
private fun enumParamSpec(vararg values: String): String {
    val literals = values.joinToString(", ") {
        val escaped = it.replace("\\", "\\\\")
            .replace("\"", "\\\"")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
        "\"$escaped\""
    }
    return """
    {
      "openrpc": "1.3.2",
      "info": { "title": "test", "version": "1.0.0" },
      "methods": [
        {
          "name": "api.pick",
          "params": [ { "name": "choice", "schema": { "type": "string", "enum": [$literals] } } ],
          "result": { "name": "PickResult", "schema": { "type": "boolean" } }
        }
      ]
    }
    """.trimIndent()
}

private fun generate(spec: String): String =
    KotlinCodeGenerator("com.example.app")
        .generate(CodegenModelBuilder().build(OpenRpcParser.parse(spec)))
        .files.joinToString("\n") { it.toString() }

/**
 * Enum constant naming for values no identifier can hold. Each of these previously failed code
 * generation inside KotlinPoet, naming its own internals rather than the value responsible.
 */
class EnumConstantNamingTest : FunSpec({

    test("a value an identifier can't hold even backticked is rebuilt from its segments") {
        val source = generate(enumParamSpec("v1.0", "v2.0"))

        source shouldContain "@SerialName(\"v1.0\")"
        source shouldContain "V10"
        source shouldContain "@SerialName(\"v2.0\")"
        source shouldContain "V20"
    }

    test("every character an identifier can't hold separates segments") {
        val source = generate(enumParamSpec("a.b", "c;d", "e[f", "g]h", "i/j", "k<l", "m>n", "o:p", "q\\r"))

        for (name in listOf("AB", "CD", "EF", "GH", "IJ", "KL", "MN", "OP", "QR")) {
            source shouldContain name
        }
    }

    test("a value that leaves no segments is named rather than dropped") {
        val source = generate(enumParamSpec("...", "-"))

        source shouldContain "Unnamed"
        // The second value leaves no segments either, so it takes a numbered name.
        source shouldContain "Unnamed2"
    }

    test("a value an identifier can only appear to hold is rebuilt too") {
        // KotlinPoet escapes these rather than refusing them, and the escape doesn't compile: a
        // backtick closes the quoting early and a line break ends the name.
        val source = generate(enumParamSpec("ab`", "c\nd", "e\rf", "`g`"))

        source shouldContain "Ab"
        source shouldContain "@SerialName(\"ab`\")"
        source shouldContain "CD"
        source shouldContain "@SerialName(\"c\\nd\")"
        source shouldContain "EF"
        // A carriage return has to survive as itself: %S would emit it as a line feed.
        source shouldContain "@SerialName(\"e\\rf\")"
        // A value the spec already wrote in backticks keeps them as its serial name, not its name.
        source shouldContain "G"
        source shouldContain "@SerialName(\"`g`\")"
        source shouldNotContain "`Ab`"
    }

    test("a value DEX can't hold is rebuilt, even though Kotlin could") {
        // d8 rejects these: "Field name 'C#' cannot be represented in dex format". Kotlin itself
        // compiles the backticked form, so only an Android build catches it.
        val source = generate(
            enumParamSpec(
                "c#", "a+b", "sign in", "e\u00a0f", "zero\u200bwidth", "end\ufff0",
                "ogham\u1680space", "math\u205fspace", "wide\u3000space", "bom\ufeffmark",
            ),
        )

        source shouldContain "C"
        source shouldContain "@SerialName(\"c#\")"
        source shouldContain "AB"
        source shouldContain "SignIn"
        source shouldContain "EF"
        source shouldContain "ZeroWidth"
        source shouldContain "End"
        source shouldContain "OghamSpace"
        source shouldContain "MathSpace"
        source shouldContain "WideSpace"
        source shouldContain "BomMark"
        source shouldNotContain "`"
    }

    test("a rebuilt value that opens with a digit keeps its underscore") {
        // `1-week` is declarable as `1Week` (backticked); `1 week` isn't, so it's synthesized as
        // `_1Week` rather than taking `1Week` and pushing `1-week` to `1Week2`.
        val source = generate(enumParamSpec("1 week", "30 days", "4K HDR", "18+", "1-week", "1.0", "16:9", "10"))

        source shouldContain "@SerialName(\"1 week\")\n      _1Week"
        source shouldContain "@SerialName(\"30 days\")\n      _30Days"
        source shouldContain "@SerialName(\"4K HDR\")\n      _4kHdr"
        source shouldContain "@SerialName(\"18+\")\n      _18"
        source shouldContain "@SerialName(\"1-week\")\n      `1Week`"
        source shouldNotContain "1Week2"
        // `1.0` and `16:9` aren't declarable in Kotlin at all, so they take their words, as on main.
        source shouldContain "@SerialName(\"1.0\")\n      `10`"
        source shouldContain "@SerialName(\"16:9\")\n      `169`"
        source shouldContain "@SerialName(\"10\")\n      `102`"
    }

    test("a value keeps the name the spec wrote when an identifier can hold it") {
        val source = generate(enumParamSpec("pending", "cost\$", "my-sso", "2fa", "é"))

        source shouldContain "Pending"
        source shouldContain "`Cost\$`"
        source shouldContain "MySso"
        source shouldContain "`2fa`"
        source shouldContain "é"
    }

    test("two values that reduce to one name are numbered apart") {
        val source = generate(enumParamSpec("my-sso", "my.sso"))

        source shouldContain "MySso"
        source shouldContain "MySso2"
        source shouldContain "@SerialName(\"my.sso\")"
    }

    test("a repeated value is emitted once") {
        val source = generate(enumParamSpec("pending", "pending"))

        // Two constants of one name don't compile, so the repeat is dropped.
        Regex("\\bPending\\b").findAll(source).count() shouldBe 1
    }
})
