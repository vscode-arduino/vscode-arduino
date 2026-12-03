// Copyright (c) Elektronik Workshop. All rights reserved.
// Licensed under the MIT license.

import * as ccp from "cocopa";
import * as fs from "fs";
import * as path from "path";

const MAX_RESPONSE_FILE_DEPTH = 16;

export type ResponseFileReader = (filePath: string) => string;

export interface IPreprocessedGccCompilerCommand {
    arguments: string[];
    command: string;
    cppStandard?: string;
    forcedIncludes: string[];
}

export interface IArduinoGccResult extends ccp.Result {
    effectiveCppStandard?: string;
    forcedIncludes?: string[];
}

/**
 * GCC accepts command line arguments from @response files. Arduino platforms
 * use them for SDK include paths, defines and compiler flags, so IntelliSense
 * must expand them before passing the command to CoCoPa.
 */
export class ArduinoGccParser extends ccp.ParserGcc {

    constructor(
        trigger: ccp.IParserTrigger,
        private readonly workingDirectory: string = process.cwd(),
        private readonly readResponseFile: ResponseFileReader = defaultResponseFileReader,
    ) {
        super(trigger);
    }

    protected parse(line: string): ccp.Result {
        const preprocessed = preprocessGccCompilerCommand(
            line,
            this.workingDirectory,
            this.readResponseFile,
        );
        const result = super.parse(preprocessed.command) as IArduinoGccResult;
        result.effectiveCppStandard = preprocessed.cppStandard;
        result.forcedIncludes = preprocessed.forcedIncludes;
        return result;
    }
}

export function preprocessGccCompilerCommand(
    line: string,
    workingDirectory: string = process.cwd(),
    readResponseFile: ResponseFileReader = defaultResponseFileReader,
): IPreprocessedGccCompilerCommand {
    const initialArguments = splitGccArguments(line);
    const expandedArguments = expandResponseFiles(
        initialArguments,
        workingDirectory,
        readResponseFile,
    );
    const normalized = normalizeGccArguments(expandedArguments);

    return {
        arguments: normalized.arguments,
        command: normalized.arguments.map(quoteForShlex).join(" "),
        cppStandard: resolveCppStandard(normalized.arguments),
        forcedIncludes: normalized.forcedIncludes,
    };
}

/**
 * Finds the effective C++ standard. GCC applies repeated -std options in
 * command-line order, so the final option wins.
 */
export function resolveCppStandard(options: string[]): string | undefined {
    const aliases = new Map<string, string>([
        ["0x", "11"],
        ["1y", "14"],
        ["1z", "17"],
        ["2a", "20"],
        ["2b", "23"],
        ["2c", "26"],
    ]);
    let standard: string | undefined;

    for (const option of options) {
        const match = option.match(/^-std=(gnu\+\+|c\+\+)([a-z0-9]+)$/i);
        if (!match) {
            continue;
        }
        const version = aliases.get(match[2].toLowerCase()) || match[2];
        standard = `${match[1].toLowerCase()}${version}`;
    }

    return standard;
}

/**
 * Leaves out the built-in defines whose values depend on the C++ standard or
 * on compiler flags: __cplusplus, the __cpp_* feature-test macros,
 * __STRICT_ANSI__, __GXX_EXPERIMENTAL_CXX0X__, __GXX_RTTI and __EXCEPTIONS.
 *
 * CoCoPa queries the compiler for its built-in defines without any of the
 * sketch's flags ("-xc++ -dM -E"), so these hold the compiler's defaults -
 * GCC 8's __cplusplus=201402L for a sketch built with -std=gnu++17, or
 * __GXX_RTTI with -fno-rtti. As explicit defines they would override what
 * IntelliSense derives from cppStandard and compilerArgs, and libstdc++
 * headers such as <optional> would come up empty. Without them, IntelliSense
 * sets them itself, from the compiler and the configuration's flags.
 */
export function removeFlagDependentDefines(defines: string[]): string[] {
    const flagDependent = /^(__cplusplus|__cpp_\w+|__STRICT_ANSI__|__GXX_EXPERIMENTAL_CXX0X__|__GXX_RTTI|__EXCEPTIONS)$/;
    return defines.filter((define) => !flagDependent.test(define.split("=")[0]));
}

interface ICompilationDatabaseEntry {
    arguments?: string[];
    command?: string;
    directory?: string;
    file: string;
}

/**
 * Reads the compile command of the main sketch file from the compilation
 * database (compile_commands.json) that arduino-cli writes into the build
 * directory, as a command line like the ones arduino-cli prints, for the
 * compiler output parser.
 * @param buildDir The build directory (--build-path).
 * @param sketch The sketch file, e.g. "MySketch/MySketch.ino".
 * @returns The command line, or undefined when there is no database or no
 * entry for the sketch in it.
 */
export function readSketchCompileCommand(buildDir: string, sketch: string): string | undefined {
    let database: ICompilationDatabaseEntry[];
    try {
        database = JSON.parse(fs.readFileSync(path.join(buildDir, "compile_commands.json"), "utf8"));
    } catch (error) {
        return undefined;
    }
    // arduino-cli compiles the main sketch file as sketch/<name>.ino.cpp
    const sketchSource = `${path.basename(sketch)}.cpp`;
    const entry = (Array.isArray(database) ? database : []).find((e) =>
        typeof e.file === "string" &&
        path.basename(e.file) === sketchSource &&
        path.basename(path.dirname(e.file)) === "sketch");
    if (!entry) {
        return undefined;
    }
    if (Array.isArray(entry.arguments) && entry.arguments.length) {
        return entry.arguments.map(quoteCommandLineArgument).join(" ");
    }
    return typeof entry.command === "string" ? entry.command : undefined;
}

/**
 * Extracts the build directory when arduino-cli reuses a cached sketch object
 * file instead of printing the compile command, e.g.:
 * "Using previously compiled file: .../sketch/<sketch>.cpp.o".
 * Returns undefined for any other output line.
 */
export function extractCachedSketchBuildDir(line: string, sketch: string): string | undefined {
    const trimmed = line.trim();
    const match = trimmed.match(/^[^/\\]+:\s+(.+)$/);
    if (!match) {
        return undefined;
    }
    const objectFile = match[1].trim();
    const sketchObject = `${path.basename(sketch)}.cpp.o`;
    const sketchDir = path.dirname(objectFile);
    if (path.basename(objectFile) !== sketchObject ||
        path.basename(sketchDir) !== "sketch") {
        return undefined;
    }
    return path.dirname(sketchDir);
}

/**
 * Quotes an argument the way arduino-cli prints compiler command lines and
 * splitGccArguments() reads them: only when it contains whitespace or
 * quotes, with inner double quotes escaped.
 */
function quoteCommandLineArgument(argument: string): string {
    if (!/[\s"']/.test(argument)) {
        return argument;
    }
    return `"${argument.replace(/"/g, "\\\"")}"`;
}

export function splitGccArguments(input: string): string[] {
    const result: string[] = [];
    let current = "";
    let quote: string | undefined;
    let tokenStarted = false;

    for (let index = 0; index < input.length; index++) {
        const character = input[index];

        if (quote) {
            if (character === quote) {
                quote = undefined;
                tokenStarted = true;
            } else if (character === "\\" && input[index + 1] === quote) {
                current += quote;
                tokenStarted = true;
                index++;
            } else {
                current += character;
                tokenStarted = true;
            }
            continue;
        }

        if (character === "\"" || character === "'") {
            quote = character;
            tokenStarted = true;
        } else if (/\s/.test(character)) {
            if (tokenStarted) {
                result.push(current);
                current = "";
                tokenStarted = false;
            }
        } else if (character === "\\" &&
                   (input[index + 1] === "\"" || input[index + 1] === "'")) {
            current += input[index + 1];
            tokenStarted = true;
            index++;
        } else {
            current += character;
            tokenStarted = true;
        }
    }

    if (tokenStarted) {
        result.push(current);
    }

    return result;
}

function defaultResponseFileReader(filePath: string): string {
    return fs.readFileSync(filePath, "utf8");
}

function expandResponseFiles(
    compilerArguments: string[],
    workingDirectory: string,
    readResponseFile: ResponseFileReader,
    activeFiles: string[] = [],
    depth: number = 0,
): string[] {
    const result: string[] = [];

    for (const argument of compilerArguments) {
        if (!argument.startsWith("@") || argument.length === 1) {
            result.push(argument);
            continue;
        }

        const responsePath = resolveResponseFilePath(argument.slice(1), workingDirectory);
        if (depth >= MAX_RESPONSE_FILE_DEPTH || activeFiles.indexOf(responsePath) !== -1) {
            result.push(argument);
            continue;
        }

        try {
            const content = readResponseFile(responsePath);
            const responseArguments = splitGccArguments(content);
            result.push(...expandResponseFiles(
                responseArguments,
                workingDirectory,
                readResponseFile,
                [...activeFiles, responsePath],
                depth + 1,
            ));
        } catch (error) {
            // Preserve unreadable response arguments for the compiler rather
            // than dropping information or aborting IntelliSense generation.
            result.push(argument);
        }
    }

    return result;
}

function resolveResponseFilePath(filePath: string, workingDirectory: string): string {
    return path.normalize(path.isAbsolute(filePath)
        ? filePath
        : path.resolve(workingDirectory, filePath));
}

function normalizeGccArguments(
    compilerArguments: string[],
): { arguments: string[]; forcedIncludes: string[] } {
    const result: string[] = [];
    const forcedIncludes: string[] = [];
    let includePrefix = "";

    for (let index = 0; index < compilerArguments.length; index++) {
        const argument = compilerArguments[index];

        if (argument === "-iprefix") {
            includePrefix = compilerArguments[index + 1] || "";
            index++;
            continue;
        }
        if (argument.startsWith("-iprefix") && argument.length > "-iprefix".length) {
            includePrefix = argument.slice("-iprefix".length);
            continue;
        }

        const prefixedInclude = optionValue(
            compilerArguments,
            index,
            ["-iwithprefixbefore", "-iwithprefix"],
        );
        if (prefixedInclude) {
            result.push(`-I${path.normalize(includePrefix + prefixedInclude.value)}`);
            index += prefixedInclude.consumed;
            continue;
        }

        const include = optionValue(
            compilerArguments,
            index,
            ["-isystem", "-iquote", "-I"],
        );
        if (include) {
            result.push(`-I${path.normalize(include.value)}`);
            index += include.consumed;
            continue;
        }

        const forcedInclude = optionValue(compilerArguments, index, ["-include"]);
        if (forcedInclude) {
            forcedIncludes.push(path.normalize(forcedInclude.value));
            index += forcedInclude.consumed;
            continue;
        }

        if (argument === "--sysroot" && compilerArguments[index + 1]) {
            result.push(`--sysroot=${compilerArguments[index + 1]}`);
            index++;
            continue;
        }

        result.push(argument);
    }

    return { arguments: result, forcedIncludes };
}

function optionValue(
    compilerArguments: string[],
    index: number,
    options: string[],
): { consumed: number; value: string } | undefined {
    const argument = compilerArguments[index];

    for (const option of options) {
        if (argument === option) {
            const value = compilerArguments[index + 1];
            return value === undefined ? undefined : { consumed: 1, value };
        }
        if (argument.startsWith(option) && argument.length > option.length) {
            return { consumed: 0, value: argument.slice(option.length) };
        }
    }

    return undefined;
}

/**
 * CoCoPa tokenizes the reconstructed command with shlex. Single quotes keep
 * Windows backslashes literal; double-quoted fallback handles apostrophes.
 */
function quoteForShlex(argument: string): string {
    if (argument.indexOf("'") === -1) {
        return `'${argument}'`;
    }
    return `"${argument.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}
