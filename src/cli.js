import path from "node:path";
import process from "node:process";
import {compileFile} from "./index.js";
import {CompileError, formatDiagnostic} from "./diagnostics.js";

const VERSION = "0.1.0";

const HELP = `js2sb3 - JavaScript を Scratch 3 (.sb3) にコンパイル

使い方:
  js2sb3 build [input.js] [options]

commands:
  build                    JavaScript を sb3 にコンパイル
                           入力省略時: ./main.js
                           出力省略時: ./dist/project.sb3

build options:
  -o, --output <path>      出力 sb3
  --emit-ir <path>         最適化後 IR を JSON でも保存
  --project-json <path>    project.json を単体でも保存
  --no-optimize            IR 最適化を無効化
  -h, --help               ヘルプを表示
  -v, --version            version を表示

従来形式の "js2sb3 input.js -o output.sb3" も使用できます。
`;

const BUILD_HELP = `js2sb3 build - JavaScript を Scratch 3 (.sb3) にコンパイル

使い方:
  js2sb3 build
  js2sb3 build input.js [-o output.sb3]

input を省略した場合は、現在の作業ディレクトリにある main.js を使用します。

options:
  -o, --output <path>      出力 sb3（既定: dist/project.sb3）
  --emit-ir <path>         最適化後 IR を JSON でも保存
  --project-json <path>    project.json を単体でも保存
  --no-optimize            IR 最適化を無効化
  -h, --help               このヘルプ
`;

const parseBuildArguments = argv => {
  const result = {};
  let input = null;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "-h" || value === "--help") return {help: true};
    if (value === "-v" || value === "--version") return {version: true};
    if (value === "--no-optimize") {
      result.optimize = false;
      continue;
    }
    if (["-o", "--output", "--emit-ir", "--project-json"].includes(value)) {
      const next = argv[++index];
      if (!next) throw new Error(`${value} にはパスが必要です`);
      if (value === "-o" || value === "--output") result.output = next;
      if (value === "--emit-ir") result.emitIR = next;
      if (value === "--project-json") result.projectJSON = next;
      continue;
    }
    if (value.startsWith("-")) throw new Error(`未知の build option: ${value}`);
    if (input) throw new Error(`入力ファイルは 1 個だけ指定できます: ${value}`);
    input = value;
  }
  return {...result, input};
};

export const buildProject = async (parsed, options = {}) => {
  const cwd = options.cwd ?? process.cwd();
  const entry = path.resolve(cwd, parsed.input ?? "main.js");
  const defaultOutput = parsed.legacy
    ? path.join(
      path.dirname(entry),
      `${path.basename(entry, path.extname(entry))}.sb3`
    )
    : path.resolve(cwd, "dist/project.sb3");
  const compileOptions = {
    optimize: parsed.optimize !== false,
    output: parsed.output ? path.resolve(cwd, parsed.output) : defaultOutput,
    emitIR: parsed.emitIR ? path.resolve(cwd, parsed.emitIR) : undefined,
    projectJSON: parsed.projectJSON
      ? path.resolve(cwd, parsed.projectJSON)
      : undefined
  };
  const result = await compileFile(entry, compileOptions);
  return {entry, options: compileOptions, result};
};

const printCompilationDiagnostics = (compilation, stderr) => {
  for (const diagnostic of compilation.result.diagnostics.filter(item => item.severity === "warning")) {
    stderr.write(`${formatDiagnostic(diagnostic)}\n`);
  }
  for (const warning of compilation.result.warnings) stderr.write(`warning: ${warning}\n`);
};

export const runCLI = async (argv, io = {}) => {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const cwd = io.cwd ?? process.cwd();
  try {
    if (!argv.length || argv[0] === "-h" || argv[0] === "--help") {
      stdout.write(HELP);
      return 0;
    }
    if (argv[0] === "-v" || argv[0] === "--version") {
      stdout.write(`js2sb3 ${VERSION}\n`);
      return 0;
    }
    if (argv[0] === "new") {
      throw new Error(
        'new command はありません。作業ディレクトリに main.js を置き、"js2sb3 build" を実行してください'
      );
    }

    const isBuildCommand = argv[0] === "build";
    const parsed = parseBuildArguments(isBuildCommand ? argv.slice(1) : argv);
    if (parsed.help) {
      stdout.write(BUILD_HELP);
      return 0;
    }
    if (parsed.version) {
      stdout.write(`js2sb3 ${VERSION}\n`);
      return 0;
    }
    parsed.legacy = !isBuildCommand;
    const compilation = await buildProject(parsed, {cwd});
    printCompilationDiagnostics(compilation, stderr);
    const blockCount = compilation.result.project.targets.reduce(
      (sum, target) => sum + Object.keys(target.blocks).length,
      0
    );
    stdout.write(
      `compiled ${path.relative(cwd, compilation.entry) || path.basename(compilation.entry)} ` +
      `-> ${path.relative(cwd, compilation.options.output) || path.basename(compilation.options.output)} ` +
      `(${blockCount} blocks)\n`
    );
    return 0;
  } catch (error) {
    if (error instanceof CompileError && error.diagnostics.length) {
      for (const diagnostic of error.diagnostics) {
        stderr.write(`${formatDiagnostic(diagnostic)}\n`);
      }
    } else {
      stderr.write(`${error.message ?? error}\n`);
    }
    return 1;
  }
};
