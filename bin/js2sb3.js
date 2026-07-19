#!/usr/bin/env node
import path from "node:path";
import process from "node:process";
import {compileFile} from "../src/index.js";
import {CompileError, formatDiagnostic} from "../src/diagnostics.js";

const HELP = `js2sb3 - JavaScript を Scratch 3 (.sb3) にコンパイル

使い方:
  js2sb3 <input.js> [-o output.sb3] [options]

options:
  -o, --output <path>       出力 sb3（省略時は入力名.sb3）
  --emit-ir <path>          最適化後 IR を JSON でも保存
  --project-json <path>     project.json を単体でも保存
  --no-optimize             IR 最適化を無効化
  -h, --help                このヘルプ
  -v, --version             version を表示
`;

const parseArguments = argv => {
  const options = {optimize: true};
  let input = null;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "-h" || value === "--help") return {help: true};
    if (value === "-v" || value === "--version") return {version: true};
    if (value === "--no-optimize") {
      options.optimize = false;
      continue;
    }
    if (["-o", "--output", "--emit-ir", "--project-json"].includes(value)) {
      const next = argv[++index];
      if (!next) throw new Error(`${value} にはパスが必要です`);
      if (value === "-o" || value === "--output") options.output = next;
      if (value === "--emit-ir") options.emitIR = next;
      if (value === "--project-json") options.projectJSON = next;
      continue;
    }
    if (value.startsWith("-")) throw new Error(`未知の option: ${value}`);
    if (input) throw new Error(`入力ファイルは 1 個だけ指定できます: ${value}`);
    input = value;
  }
  if (!input) throw new Error("入力 JavaScript ファイルを指定してください");
  if (!options.output) {
    const parsed = path.parse(input);
    options.output = path.join(parsed.dir, `${parsed.name}.sb3`);
  }
  return {input, options};
};

try {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(HELP);
  } else if (parsed.version) {
    process.stdout.write("js2sb3 0.1.0\n");
  } else {
    const result = await compileFile(parsed.input, parsed.options);
    for (const diagnostic of result.diagnostics.filter(item => item.severity === "warning")) {
      process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    }
    for (const warning of result.warnings) process.stderr.write(`warning: ${warning}\n`);
    process.stdout.write(
      `compiled ${parsed.input} -> ${parsed.options.output} ` +
      `(${result.project.targets.reduce((sum, target) => sum + Object.keys(target.blocks).length, 0)} blocks)\n`
    );
  }
} catch (error) {
  if (error instanceof CompileError && error.diagnostics.length) {
    for (const diagnostic of error.diagnostics) {
      process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
    }
  } else {
    process.stderr.write(`${error.stack ?? error.message}\n`);
  }
  process.exitCode = 1;
}
