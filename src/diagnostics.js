export class CompileError extends Error {
  constructor(message, diagnostics = []) {
    super(message);
    this.name = "CompileError";
    this.diagnostics = diagnostics;
  }
}

export class DiagnosticBag {
  constructor() {
    this.items = [];
  }

  add(message, node = null, modulePath = null, severity = "error") {
    const location = node?.loc?.start
      ? {line: node.loc.start.line, column: node.loc.start.column + 1}
      : null;
    this.items.push({severity, message, modulePath, location});
  }

  warn(message, node = null, modulePath = null) {
    this.add(message, node, modulePath, "warning");
  }

  error(message, node = null, modulePath = null) {
    this.add(message, node, modulePath, "error");
  }

  throwIfErrors() {
    const errors = this.items.filter(item => item.severity === "error");
    if (!errors.length) return;
    const rendered = errors.map(formatDiagnostic).join("\n");
    throw new CompileError(`JavaScript のコンパイルに失敗しました:\n${rendered}`, this.items);
  }
}

export const formatDiagnostic = diagnostic => {
  const file = diagnostic.modulePath ? `${diagnostic.modulePath}:` : "";
  const location = diagnostic.location
    ? `${diagnostic.location.line}:${diagnostic.location.column}: `
    : "";
  return `${file}${location}${diagnostic.severity}: ${diagnostic.message}`;
};
