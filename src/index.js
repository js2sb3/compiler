import fs from "node:fs/promises";
import path from "node:path";
import {compileGraphToIR} from "./compiler/ast-compiler.js";
import {makeVirtualModule, loadModuleGraph} from "./module-loader.js";
import {optimizeIR} from "./optimizer.js";
import {makeSb3Archive} from "./sb3/archive.js";
import {emitProject} from "./sb3/emitter.js";
import {assertValidProject, validateProject} from "./sb3/validator.js";

const finishCompilation = (graph, options = {}) => {
  const compiled = compileGraphToIR(graph, options);
  const ir = options.optimize === false ? compiled.ir : optimizeIR(compiled.ir);
  const emitted = emitProject(ir, options);
  const validation = assertValidProject(emitted.project);
  const sb3 = makeSb3Archive(emitted);
  return {
    ir,
    project: emitted.project,
    assets: emitted.assets,
    sb3,
    diagnostics: compiled.diagnostics,
    warnings: [...emitted.warnings, ...validation.warnings]
  };
};

export const compileSource = async (source, options = {}) => {
  const graph = makeVirtualModule(source, options);
  return finishCompilation(graph, options);
};

export const compileFile = async (inputPath, options = {}) => {
  const graph = await loadModuleGraph(inputPath);
  const result = finishCompilation(graph, options);
  if (options.output) {
    await fs.mkdir(path.dirname(path.resolve(options.output)), {recursive: true});
    await fs.writeFile(options.output, result.sb3);
  }
  if (options.emitIR) {
    await fs.mkdir(path.dirname(path.resolve(options.emitIR)), {recursive: true});
    await fs.writeFile(options.emitIR, `${JSON.stringify(result.ir, null, 2)}\n`);
  }
  if (options.projectJSON) {
    await fs.mkdir(path.dirname(path.resolve(options.projectJSON)), {recursive: true});
    await fs.writeFile(options.projectJSON, `${JSON.stringify(result.project, null, 2)}\n`);
  }
  return result;
};

export {
  compileGraphToIR,
  emitProject,
  makeSb3Archive,
  validateProject,
  assertValidProject
};
