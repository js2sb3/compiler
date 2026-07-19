import fs from "node:fs/promises";
import path from "node:path";
import {parse} from "acorn";
import {DiagnosticBag} from "./diagnostics.js";

const parseJavaScript = (source, filePath, diagnostics) => {
  const common = {
    ecmaVersion: "latest",
    locations: true,
    allowAwaitOutsideFunction: true,
    allowHashBang: true
  };
  try {
    return parse(source, {...common, sourceType: "module"});
  } catch (moduleError) {
    try {
      return parse(source, {...common, sourceType: "script", allowReturnOutsideFunction: false});
    } catch {
      diagnostics.error(moduleError.message, {loc: moduleError.loc ? {start: moduleError.loc} : null}, filePath);
      return {type: "Program", body: [], sourceType: "script", loc: null};
    }
  }
};

const moduleSpecifiers = ast => {
  const result = [];
  for (const node of ast.body) {
    if (node.type === "ImportDeclaration") result.push(node.source.value);
    if (
      (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") &&
      node.source
    ) {
      result.push(node.source.value);
    }
  }
  return result;
};

const resolveLocalModule = async (fromPath, specifier) => {
  if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
    throw new Error(`外部 package import は未対応です: ${specifier}`);
  }
  const base = path.resolve(path.dirname(fromPath), specifier);
  const candidates = path.extname(base)
    ? [base]
    : [base, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) return await fs.realpath(candidate);
    } catch {
      // Try the next conventional extension.
    }
  }
  throw new Error(`import 先が見つかりません: ${specifier} (${fromPath})`);
};

export const loadModuleGraph = async (entryPath, diagnostics = new DiagnosticBag()) => {
  const modules = new Map();
  const visiting = new Set();
  const ordered = [];

  const visit = async filePath => {
    const realPath = await fs.realpath(filePath);
    if (modules.has(realPath)) return modules.get(realPath);
    if (visiting.has(realPath)) return null;
    visiting.add(realPath);
    const source = await fs.readFile(realPath, "utf8");
    const ast = parseJavaScript(source, realPath, diagnostics);
    const record = {
      id: realPath,
      path: realPath,
      name: path.basename(realPath, path.extname(realPath)),
      source,
      ast,
      dependencies: new Map()
    };
    modules.set(realPath, record);
    for (const specifier of moduleSpecifiers(ast)) {
      try {
        const dependencyPath = await resolveLocalModule(realPath, specifier);
        const dependency = await visit(dependencyPath);
        if (dependency) record.dependencies.set(specifier, dependency);
      } catch (error) {
        diagnostics.error(error.message, null, realPath);
      }
    }
    visiting.delete(realPath);
    ordered.push(record);
    return record;
  };

  const entry = await visit(path.resolve(entryPath));
  diagnostics.throwIfErrors();
  return {entry, modules: ordered, diagnostics};
};

export const makeVirtualModule = (source, options = {}, diagnostics = new DiagnosticBag()) => {
  const filePath = options.filename ?? "<memory>.js";
  const ast = parseJavaScript(source, filePath, diagnostics);
  diagnostics.throwIfErrors();
  const record = {
    id: filePath,
    path: filePath,
    name: path.basename(filePath, path.extname(filePath)),
    source,
    ast,
    dependencies: new Map()
  };
  return {entry: record, modules: [record], diagnostics};
};
