import {createHash} from "node:crypto";
import {IdFactory} from "../ids.js";

const WHITE_BACKDROP = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360"><rect width="480" height="360" fill="#fff"/></svg>`;
const MAIN_COSTUME = `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><rect x="2" y="2" width="44" height="44" rx="10" fill="#ffab19"/><path d="M17 14v14c0 4-2 6-6 6" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/><path d="M36 17c-2-3-10-3-10 1 0 5 11 2 11 9 0 6-10 7-13 2" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/></svg>`;

const INPUT_TYPES = {
  data_setvariableto: {VALUE: "text"},
  data_changevariableby: {VALUE: "number"},
  data_addtolist: {ITEM: "text"},
  data_deleteoflist: {INDEX: "integer"},
  data_insertatlist: {INDEX: "integer", ITEM: "text"},
  data_replaceitemoflist: {INDEX: "integer", ITEM: "text"},
  data_itemoflist: {INDEX: "integer"},
  data_itemnumoflist: {ITEM: "text"},
  data_listcontainsitem: {ITEM: "text"},
  looks_say: {MESSAGE: "text"},
  looks_sayforsecs: {MESSAGE: "text", SECS: "positive"},
  control_wait: {DURATION: "positive"},
  sensing_askandwait: {QUESTION: "text"},
  control_if: {CONDITION: "boolean", SUBSTACK: "stack"},
  control_if_else: {CONDITION: "boolean", SUBSTACK: "stack", SUBSTACK2: "stack"},
  control_repeat: {TIMES: "whole", SUBSTACK: "stack"},
  control_repeat_until: {CONDITION: "boolean", SUBSTACK: "stack"},
  operator_add: {NUM1: "number", NUM2: "number"},
  operator_subtract: {NUM1: "number", NUM2: "number"},
  operator_multiply: {NUM1: "number", NUM2: "number"},
  operator_divide: {NUM1: "number", NUM2: "number"},
  operator_random: {FROM: "number", TO: "number"},
  operator_gt: {OPERAND1: "text", OPERAND2: "text"},
  operator_lt: {OPERAND1: "text", OPERAND2: "text"},
  operator_equals: {OPERAND1: "text", OPERAND2: "text"},
  operator_and: {OPERAND1: "boolean", OPERAND2: "boolean"},
  operator_or: {OPERAND1: "boolean", OPERAND2: "boolean"},
  operator_not: {OPERAND: "boolean"},
  operator_join: {STRING1: "text", STRING2: "text"},
  operator_letter_of: {LETTER: "whole", STRING: "text"},
  operator_length: {STRING: "text"},
  operator_contains: {STRING1: "text", STRING2: "text"},
  operator_mod: {NUM1: "number", NUM2: "number"},
  operator_round: {NUM: "number"},
  operator_mathop: {NUM: "number"},
  motion_gotoxy: {X: "number", Y: "number"},
  pen_setPenColorToColor: {COLOR: "color"},
  pen_setPenSizeTo: {SIZE: "number"}
};

const FIELD_CHOICES = {
  STOP_OPTION: new Set(["all", "this script", "other scripts in sprite"]),
  OPERATOR: new Set([
    "abs", "floor", "ceiling", "sqrt", "sin", "cos", "tan",
    "asin", "acos", "atan", "ln", "log", "e ^", "10 ^"
  ])
};

const primitiveCode = type => {
  switch (type) {
    case "positive": return 5;
    case "whole": return 6;
    case "integer": return 7;
    case "angle": return 8;
    case "color": return 9;
    case "text": return 10;
    default: return 4;
  }
};

const colorPrimitiveValue = value => {
  if (typeof value === "string" && value.startsWith("#")) return value;
  const rgb = Number(value) >>> 0;
  return `#${(rgb & 0xffffff).toString(16).padStart(6, "0")}`;
};

const primitive = (value, type = "number") => [
  primitiveCode(type),
  type === "color"
    ? colorPrimitiveValue(value)
    : value === null || value === undefined ? "" : value
];

const fieldValue = value => Array.isArray(value) ? value : [String(value)];

export class SB3Emitter {
  constructor(ir, options = {}) {
    this.ir = ir;
    this.options = options;
    this.ids = new IdFactory(`${ir.meta?.source ?? "project"}:sb3`);
    this.blocks = {};
    this.warnings = [];
  }

  newBlock(opcode, parent, options = {}) {
    const id = this.ids.next("block", `${opcode}:${options.hint ?? ""}`);
    this.blocks[id] = {
      opcode,
      next: null,
      parent,
      inputs: {},
      fields: {},
      shadow: Boolean(options.shadow),
      topLevel: Boolean(options.topLevel)
    };
    if (options.topLevel) {
      this.blocks[id].x = options.x ?? 0;
      this.blocks[id].y = options.y ?? 0;
    }
    return id;
  }

  makeBooleanLiteral(value, parent) {
    const id = this.newBlock("operator_equals", parent, {hint: `boolean:${value}`});
    this.blocks[id].inputs = {
      OPERAND1: [1, primitive(1, "text")],
      OPERAND2: [1, primitive(value ? 1 : 0, "text")]
    };
    return id;
  }

  emitInput(expression, parent, expected = "text") {
    if (expression === null || expression === undefined) {
      return expected === "boolean"
        ? [2, this.makeBooleanLiteral(false, parent)]
        : [1, primitive("", expected)];
    }
    if (expression.op === "literal") {
      if (expression.valueType === "boolean" || expected === "boolean") {
        return [2, this.makeBooleanLiteral(Boolean(expression.value), parent)];
      }
      const type = expression.valueType === "text" ? "text" : expected;
      return [1, primitive(expression.value, type)];
    }
    if (expression.op === "data_variable") {
      const compact = [12, expression.variable.name, expression.variable.id];
      return expected === "boolean"
        ? [2, this.emitBooleanCoercion(expression, parent)]
        : [3, compact, primitive(expected === "text" ? "" : 0, expected)];
    }
    if (expression.op === "data_listcontents") {
      const compact = [13, expression.list.name, expression.list.id];
      return [3, compact, primitive("", "text")];
    }
    const reporterId = this.emitExpression(expression, parent);
    if (expected === "boolean") return [2, reporterId];
    return [3, reporterId, primitive(expected === "text" ? "" : 0, expected)];
  }

  emitBooleanCoercion(expression, parent) {
    const id = this.newBlock("operator_not", parent, {hint: "boolean-coercion"});
    const inner = this.newBlock("operator_equals", id, {hint: "falsey"});
    this.blocks[inner].inputs = {
      OPERAND1: this.emitInput(expression, inner, "text"),
      OPERAND2: [1, primitive(0, "text")]
    };
    this.blocks[id].inputs = {OPERAND: [2, inner]};
    return id;
  }

  emitExpression(expression, parent) {
    if (expression.op === "literal") {
      if (expression.valueType === "boolean") return this.makeBooleanLiteral(expression.value, parent);
      const id = this.newBlock(
        expression.valueType === "text" ? "text" : "math_number",
        parent,
        {shadow: true, hint: "standalone-literal"}
      );
      this.blocks[id].fields = expression.valueType === "text"
        ? {TEXT: [String(expression.value ?? "")]}
        : {NUM: [String(expression.value ?? 0)]};
      return id;
    }
    if (expression.op === "data_variable") {
      const id = this.newBlock("data_variable", parent, {hint: expression.variable.name});
      this.blocks[id].fields = {
        VARIABLE: [expression.variable.name, expression.variable.id]
      };
      return id;
    }
    if (expression.op === "data_listcontents") {
      const id = this.newBlock("data_listcontents", parent, {hint: expression.list.name});
      this.blocks[id].fields = {LIST: [expression.list.name, expression.list.id]};
      return id;
    }
    if (
      expression.op === "argument_reporter_string_number" ||
      expression.op === "argument_reporter_boolean"
    ) {
      const id = this.newBlock(expression.op, parent, {hint: expression.argument?.name});
      this.blocks[id].fields = {VALUE: [expression.argument?.name ?? expression.fields?.VALUE ?? ""]};
      return id;
    }
    const id = this.newBlock(expression.op, parent, {hint: expression.id});
    const expectedInputs = INPUT_TYPES[expression.op] ?? {};
    for (const [name, input] of Object.entries(expression.inputs ?? {})) {
      this.blocks[id].inputs[name] = this.emitInput(input, id, expectedInputs[name] ?? "text");
    }
    this.blocks[id].fields = this.emitFields(expression, expression.fields ?? {});
    return id;
  }

  emitFields(node, fields) {
    const emitted = {};
    for (const [name, value] of Object.entries(fields)) {
      if (FIELD_CHOICES[name] && !FIELD_CHOICES[name].has(String(value))) {
        this.warnings.push(`未知の ${name} 選択値: ${value}`);
      }
      emitted[name] = fieldValue(value);
    }
    if (node.variable) emitted.VARIABLE = [node.variable.name, node.variable.id];
    if (node.list) emitted.LIST = [node.list.name, node.list.id];
    return emitted;
  }

  procedureMutation(procedure, includeNames = false) {
    const placeholders = procedure.params.map(param => param.type === "boolean" ? "%b" : "%s");
    const proccode = [procedure.name, ...placeholders].join(" ");
    const mutation = {
      tagName: "mutation",
      children: [],
      proccode,
      argumentids: JSON.stringify(procedure.params.map(param => param.id)),
      warp: String(procedure.warp)
    };
    if (includeNames) {
      mutation.argumentnames = JSON.stringify(procedure.params.map(param => param.name));
      mutation.argumentdefaults = JSON.stringify(procedure.params.map(param => param.default));
    }
    return mutation;
  }

  emitProcedureCall(statement, parent) {
    const id = this.newBlock("procedures_call", parent, {hint: statement.procedure.name});
    const procedure = statement.procedure;
    this.blocks[id].mutation = this.procedureMutation(procedure);
    procedure.params.forEach((param, index) => {
      this.blocks[id].inputs[param.id] = this.emitInput(
        statement.arguments[index] ?? {op: "literal", value: param.default, valueType: param.type === "boolean" ? "boolean" : "text"},
        id,
        param.type === "boolean" ? "boolean" : "text"
      );
    });
    return id;
  }

  emitStatement(statement, parent) {
    if (statement.op === "procedures_call") return this.emitProcedureCall(statement, parent);
    const id = this.newBlock(statement.op, parent, {hint: statement.id});
    const expectedInputs = INPUT_TYPES[statement.op] ?? {};
    for (const [name, input] of Object.entries(statement.inputs ?? {})) {
      if (Array.isArray(input)) {
        const first = this.emitSequence(input, id);
        if (first) this.blocks[id].inputs[name] = [2, first];
      } else {
        this.blocks[id].inputs[name] = this.emitInput(input, id, expectedInputs[name] ?? "text");
      }
    }
    this.blocks[id].fields = this.emitFields(statement, statement.fields ?? {});
    if (statement.op === "control_stop") {
      this.blocks[id].mutation = {
        tagName: "mutation",
        children: [],
        hasnext: String(statement.fields?.STOP_OPTION !== "all")
      };
    }
    return id;
  }

  emitSequence(statements, parent) {
    let first = null;
    let previous = null;
    for (const statement of statements ?? []) {
      const id = this.emitStatement(statement, previous ?? parent);
      if (!first) first = id;
      if (previous) {
        this.blocks[previous].next = id;
        this.blocks[id].parent = previous;
      }
      previous = id;
      if (
        statement.op === "control_stop" &&
        statement.fields?.STOP_OPTION === "all"
      ) {
        break;
      }
    }
    return first;
  }

  emitEventScript(script, index) {
    const id = this.newBlock(script.hat.op, null, {
      topLevel: true,
      x: 0,
      y: index * 360,
      hint: script.id
    });
    this.blocks[id].fields = Object.fromEntries(
      Object.entries(script.hat.fields ?? {}).map(([name, value]) => [name, fieldValue(value)])
    );
    const first = this.emitSequence(script.body, id);
    this.blocks[id].next = first;
    return id;
  }

  emitProcedure(procedure, position) {
    const definitionId = this.newBlock("procedures_definition", null, {
      topLevel: true,
      x: position.x,
      y: position.y,
      hint: procedure.name
    });
    const prototypeId = this.newBlock("procedures_prototype", definitionId, {
      shadow: true,
      hint: `${procedure.name}:prototype`
    });
    this.blocks[definitionId].inputs.custom_block = [1, prototypeId];
    this.blocks[prototypeId].mutation = this.procedureMutation(procedure, true);
    for (const param of procedure.params) {
      const argumentId = this.newBlock(
        param.type === "boolean"
          ? "argument_reporter_boolean"
          : "argument_reporter_string_number",
        prototypeId,
        {shadow: true, hint: `${procedure.name}:${param.name}`}
      );
      this.blocks[argumentId].fields.VALUE = [param.name];
      this.blocks[prototypeId].inputs[param.id] = [1, argumentId];
    }
    const first = this.emitSequence(procedure.body, definitionId);
    this.blocks[definitionId].next = first;
    return definitionId;
  }

  statementCount(statements) {
    let count = 0;
    for (const statement of statements ?? []) {
      count += 1;
      for (const input of Object.values(statement.inputs ?? {})) {
        if (Array.isArray(input)) count += this.statementCount(input);
      }
    }
    return count;
  }

  layoutProcedures(procedures) {
    const userHeights = [0, 0, 0];
    const generatedHeights = [0, 0, 0];
    const positions = new Map();
    for (const procedure of procedures) {
      const heights = procedure.generated ? generatedHeights : userHeights;
      const column = heights.indexOf(Math.min(...heights));
      const baseColumn = procedure.generated ? 4 : 1;
      positions.set(procedure, {
        x: (baseColumn + column) * 420,
        y: heights[column]
      });
      const estimatedHeight = Math.max(220, 100 + this.statementCount(procedure.body) * 34);
      heights[column] += estimatedHeight + 80;
    }
    return positions;
  }

  emitProject() {
    this.ir.scripts.forEach((script, index) => this.emitEventScript(script, index));
    const orderedProcedures = [
      ...this.ir.procedures.filter(procedure => !procedure.generated),
      ...this.ir.procedures.filter(procedure => procedure.generated)
    ];
    const positions = this.layoutProcedures(orderedProcedures);
    orderedProcedures.forEach(procedure => this.emitProcedure(procedure, positions.get(procedure)));
    const usesPen = Object.values(this.blocks).some(block => (
      !Array.isArray(block) && block.opcode.startsWith("pen_")
    ));

    const backdropAssetId = createHash("md5").update(WHITE_BACKDROP).digest("hex");
    const mainAssetId = createHash("md5").update(MAIN_COSTUME).digest("hex");
    const stage = {
      isStage: true,
      name: "Stage",
      variables: {},
      lists: {},
      broadcasts: {},
      blocks: {},
      comments: {},
      currentCostume: 0,
      costumes: [{
        assetId: backdropAssetId,
        name: "backdrop1",
        bitmapResolution: 1,
        md5ext: `${backdropAssetId}.svg`,
        dataFormat: "svg",
        rotationCenterX: 240,
        rotationCenterY: 180
      }],
      sounds: [],
      volume: 100,
      layerOrder: 0,
      tempo: 60,
      videoTransparency: 50,
      videoState: "on",
      textToSpeechLanguage: null
    };
    const main = {
      isStage: false,
      name: "main",
      variables: Object.fromEntries(this.ir.variables.map(variable => [
        variable.id,
        [variable.name, variable.initial]
      ])),
      lists: Object.fromEntries(this.ir.lists.map(list => [
        list.id,
        [list.name, list.initial]
      ])),
      broadcasts: {},
      blocks: this.blocks,
      comments: {},
      currentCostume: 0,
      costumes: [{
        assetId: mainAssetId,
        name: "main",
        bitmapResolution: 1,
        md5ext: `${mainAssetId}.svg`,
        dataFormat: "svg",
        rotationCenterX: 24,
        rotationCenterY: 24
      }],
      sounds: [],
      volume: 100,
      layerOrder: 1,
      visible: !usesPen,
      x: 0,
      y: 0,
      size: 100,
      direction: 90,
      draggable: false,
      rotationStyle: "all around"
    };
    return {
      project: {
        targets: [stage, main],
        monitors: [],
        extensions: usesPen ? ["pen"] : [],
        meta: {
          semver: "3.0.0",
          vm: "0.1.0-js2sb3",
          agent: "js2sb3"
        }
      },
      assets: new Map([
        [`${backdropAssetId}.svg`, WHITE_BACKDROP],
        [`${mainAssetId}.svg`, MAIN_COSTUME]
      ]),
      warnings: this.warnings
    };
  }
}

export const emitProject = (ir, options = {}) => new SB3Emitter(ir, options).emitProject();
