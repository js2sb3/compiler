import {IdFactory, sanitizeName} from "./ids.js";

export const literal = (value, valueType = null) => ({
  op: "literal",
  value,
  valueType: valueType ?? (
    typeof value === "number" ? "number" :
    typeof value === "boolean" ? "boolean" :
    "text"
  )
});

export const booleanLiteral = value => literal(Boolean(value), "boolean");

export class IRProject {
  constructor(seed = "project") {
    this.format = "js2sb3-ir";
    this.version = 1;
    this.ids = new IdFactory(seed);
    this.variables = [];
    this.lists = [];
    this.scripts = [];
    this.procedures = [];
    this.classes = [];
    this.meta = {source: seed};
    this.variableKeys = new Map();
    this.listKeys = new Map();
    this.procedureKeys = new Map();
    this.usedVariableNames = new Map();
    this.usedListNames = new Map();
    this.usedProcedureNames = new Map();
  }

  uniqueDisplayName(base, usedMap) {
    const clean = sanitizeName(base);
    const seen = usedMap.get(clean) ?? 0;
    usedMap.set(clean, seen + 1);
    return seen === 0 ? clean : `${clean}_${seen + 1}`;
  }

  variable(key, preferredName, options = {}) {
    if (this.variableKeys.has(key)) return this.variableKeys.get(key);
    const item = {
      id: this.ids.next("variable", key),
      name: this.uniqueDisplayName(preferredName, this.usedVariableNames),
      initial: options.initial ?? 0,
      internal: Boolean(options.internal),
      kind: options.kind ?? "var"
    };
    this.variables.push(item);
    this.variableKeys.set(key, item);
    return item;
  }

  list(key, preferredName, options = {}) {
    if (this.listKeys.has(key)) return this.listKeys.get(key);
    const item = {
      id: this.ids.next("list", key),
      name: this.uniqueDisplayName(preferredName, this.usedListNames),
      initial: options.initial ?? [],
      internal: Boolean(options.internal)
    };
    this.lists.push(item);
    this.listKeys.set(key, item);
    return item;
  }

  procedure(key, preferredName, params = [], options = {}) {
    if (this.procedureKeys.has(key)) return this.procedureKeys.get(key);
    const procedure = {
      id: this.ids.next("procedure", key),
      name: this.uniqueDisplayName(preferredName, this.usedProcedureNames),
      params: params.map((param, index) => ({
        id: this.ids.next("argument", `${key}:${index}:${param.name}`),
        name: sanitizeName(param.name),
        type: param.type === "boolean" ? "boolean" : "value",
        default: param.default ?? (param.type === "boolean" ? false : "")
      })),
      warp: options.warp !== false,
      generated: Boolean(options.generated),
      sourceName: options.sourceName ?? preferredName,
      body: [],
      returnVariable: options.returnVariable ?? null
    };
    this.procedures.push(procedure);
    this.procedureKeys.set(key, procedure);
    return procedure;
  }

  expression(op, inputs = {}, fields = {}, extra = {}) {
    return {
      id: this.ids.next("expression", op),
      op,
      inputs,
      fields,
      ...extra
    };
  }

  statement(op, inputs = {}, fields = {}, extra = {}) {
    return {
      id: this.ids.next("statement", op),
      op,
      inputs,
      fields,
      ...extra
    };
  }

  eventScript(body, options = {}) {
    const script = {
      id: this.ids.next("script", "green-flag"),
      kind: "event",
      hat: {op: options.hat ?? "event_whenflagclicked", fields: options.fields ?? {}},
      body
    };
    this.scripts.push(script);
    return script;
  }

  variableExpression(variable) {
    return this.expression("data_variable", {}, {}, {variable});
  }

  listExpression(list) {
    return this.expression("data_listcontents", {}, {}, {list});
  }

  argumentExpression(param) {
    return this.expression(
      param.type === "boolean"
        ? "argument_reporter_boolean"
        : "argument_reporter_string_number",
      {},
      {VALUE: param.name},
      {argument: param}
    );
  }

  setVariable(variable, value) {
    return this.statement(
      "data_setvariableto",
      {VALUE: value},
      {VARIABLE: variable.name},
      {variable}
    );
  }

  changeVariable(variable, value) {
    return this.statement(
      "data_changevariableby",
      {VALUE: value},
      {VARIABLE: variable.name},
      {variable}
    );
  }

  call(procedure, args = []) {
    return this.statement(
      "procedures_call",
      {},
      {},
      {procedure, arguments: args}
    );
  }

  toJSON() {
    return {
      format: this.format,
      version: this.version,
      meta: this.meta,
      variables: this.variables,
      lists: this.lists,
      classes: this.classes,
      scripts: this.scripts,
      procedures: this.procedures
    };
  }
}

export const variableReads = node => {
  const found = new Set();
  const visit = value => {
    if (!value || typeof value !== "object") return;
    if (value.op === "data_variable" && value.variable) found.add(value.variable.id);
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    Object.values(value).forEach(visit);
  };
  visit(node);
  return found;
};
