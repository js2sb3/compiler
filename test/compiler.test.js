import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {strFromU8, unzipSync} from "fflate";
import minilog from "minilog";
import ScratchVM from "scratch-vm";
import {compileFile, compileSource, validateProject} from "../src/index.js";
import {IRProject, literal} from "../src/ir.js";
import {optimizeIR} from "../src/optimizer.js";

minilog.disable();

const mainTarget = result => (
  result.project.targets.find(target => !target.isStage && target.name === "main")
);

const runProject = async (result, timeoutMs = 600) => {
  const vm = new ScratchVM();
  await vm.loadProject(result.sb3);
  const output = [];
  vm.runtime.on("SAY", (_target, _type, text) => output.push(String(text)));
  vm.start();
  vm.greenFlag();
  await new Promise(resolve => {
    const timeout = setTimeout(resolve, timeoutMs);
    vm.runtime.once("PROJECT_RUN_STOP", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  vm.stopAll();
  clearInterval(vm.runtime._steppingInterval);
  vm.runtime._steppingInterval = null;
  return {vm, output};
};

test("valid deterministic sb3 archive with Scratch-compatible metadata", async () => {
  const source = "let x = 2; say(x <= 3); say(x >= 1);";
  const first = await compileSource(source, {filename: "basic.js"});
  const second = await compileSource(source, {filename: "basic.js"});

  assert.deepEqual(first.sb3, second.sb3);
  assert.equal(first.project.meta.semver, "3.0.0");
  assert.match(first.project.meta.vm, /^\d+\.\d+\.\d+(?:$|-)/);
  assert.deepEqual(validateProject(first.project).errors, []);

  const archive = unzipSync(first.sb3);
  assert.ok(archive["project.json"]);
  const archivedProject = JSON.parse(strFromU8(archive["project.json"]));
  assert.equal(archivedProject.meta.vm, "0.1.0-js2sb3");
  assert.ok(Object.keys(archive).some(name => name.endsWith(".svg")));

  const opcodes = new Set(
    Object.values(mainTarget(first).blocks)
      .filter(block => !Array.isArray(block))
      .map(block => block.opcode)
  );
  assert.ok(opcodes.has("operator_not"));
  assert.ok(opcodes.has("operator_gt"));
  assert.ok(opcodes.has("operator_lt"));
  assert.deepEqual(first.project.targets.find(target => target.isStage).blocks, {});
  assert.ok(Object.keys(mainTarget(first).blocks).length > 0);
});

test("canvas2d renders framebuffer pixels with Pen at Scratch stage coordinates", async () => {
  const result = await compileSource(`
    const framebuffer = [
      0xff0000, 0x00ff00,
      0x0000ff, 0xffffff
    ];
    canvas2d(framebuffer, 2, 2);
  `, {filename: "canvas2d.js"});

  const main = mainTarget(result);
  assert.deepEqual(result.project.extensions, ["pen"]);
  assert.equal(main.visible, false);

  const renderer = result.ir.procedures.find(procedure => (
    procedure.name.includes("canvas2d_render")
  ));
  assert.ok(renderer);
  assert.equal(renderer.warp, true);
  assert.deepEqual(renderer.body.map(statement => statement.op), [
    "pen_setPenSizeTo",
    "procedures_call",
    "data_setvariableto",
    "data_setvariableto",
    "control_repeat_until"
  ]);
  assert.equal(renderer.body[0].inputs.SIZE.value, 1);

  const loopBody = renderer.body.at(-1).inputs.SUBSTACK;
  const drawPixel = loopBody[0].inputs.SUBSTACK;
  assert.deepEqual(drawPixel.map(statement => statement.op), [
    "procedures_call",
    "pen_setPenColorToColor",
    "motion_gotoxy",
    "pen_penDown",
    "pen_penUp"
  ]);
  const goTo = drawPixel[2];
  assert.equal(goTo.inputs.X.op, "operator_subtract");
  assert.equal(goTo.inputs.X.inputs.NUM2.value, 240);
  assert.equal(goTo.inputs.Y.op, "operator_subtract");
  assert.equal(goTo.inputs.Y.inputs.NUM1.value, 180);

  const colorBlock = Object.values(main.blocks).find(block => (
    block?.opcode === "pen_setPenColorToColor"
  ));
  assert.ok(Object.values(main.blocks).some(block => (
    block?.opcode === "pen_setPenSizeTo"
  )));
  assert.ok(!Object.values(main.blocks).some(block => (
    block?.opcode === "pen_setPenSizeToSize"
  )));
  assert.equal(colorBlock.inputs.COLOR[2][0], 9);
  assert.equal(colorBlock.inputs.COLOR[2][1], "#000000");

  const {vm} = await runProject(result);
  const target = vm.runtime.targets.find(item => !item.isStage);
  assert.equal(target.x, -239);
  assert.equal(target.y, 179);
});

test("canvas2d array storage crosses Scratch's 200,000-item list limit", async () => {
  const result = await compileSource(`
    const values = [];
    values.length = 200001;
    values[200000] = 42;
    say(values[200000]);
    canvas2d([0], 1, 1);
  `, {filename: "canvas2d-large-array.js"});

  const valuePages = result.ir.lists.filter(list => (
    list.name.startsWith("js_array_values")
  ));
  const metadataPages = result.ir.lists.filter(list => (
    list.name.startsWith("js_array_lengths")
  ));
  assert.ok(valuePages.length > 1);
  assert.ok(metadataPages.length > 1);

  const {output} = await runProject(result, 5000);
  assert.deepEqual(output, ["42"]);
});

test("official Scratch VM loads and runs class, inheritance, break and continue", async () => {
  const result = await compileSource(`
    class Base {
      constructor(name) { this.name = name; }
      label() { return this.name; }
    }
    class Item extends Base {
      constructor(value) {
        super("item");
        this.value = value;
      }
      twice() { return this.value * 2; }
    }
    const item = new Item(6);
    const second = new Item(3);
    say(item.label());
    say(item.twice());
    say(second.twice());
    say(item instanceof Item);
    say(item instanceof Base);
    for (let i = 0; i < 5; i++) {
      if (i === 1) continue;
      if (i === 3) break;
      say(i);
    }
    say("after");
  `, {filename: "class.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["item", "12", "6", "1", "1", "0", "2", "after"]);

  const definitions = Object.values(mainTarget(result).blocks)
    .filter(block => block?.opcode === "procedures_definition");
  assert.ok(definitions.length > 0);
  assert.ok(definitions.every(block => block.inputs.custom_block));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("for") && procedure.generated));
  assert.deepEqual(result.ir.meta.staticObjectShapes, [
    {id: 1, properties: ["name"], class: "Base"},
    {id: 2, properties: ["name", "value"], class: "Item"}
  ]);
  assert.ok(result.ir.lists.some(list => list.name === "js_static_values"));
  assert.ok(!result.ir.procedures.some(procedure => (
    procedure.name.includes("obj_get") ||
    procedure.name.includes("obj_set")
  )));
});

test("class with dynamic property names uses the searchable object heap", async () => {
  const result = await compileSource(`
    class Dynamic {
      constructor(key, value) { this[key] = value; }
      read(key) { return this[key]; }
    }
    const object = new Dynamic("x", 9);
    say(object.read("x"));
  `, {filename: "dynamic-class.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["9"]);
  assert.deepEqual(result.ir.meta.staticObjectShapes, []);
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("obj_get")));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("obj_set")));
  assert.ok(result.ir.lists.some(list => list.name === "js_heap_keys"));
});

test("Math helpers and radians conversion execute with JavaScript-like results", async () => {
  const result = await compileSource(`
    say(Math.sin(Math.PI / 2));
    say(Math.acos(0));
    say(Math.clz32(1));
    say(Math.clz32(0));
    say(Math.trunc(-1.9));
    say(Math.fround(1.337));
    say(Math.f16round(1.337));
    say(Math.imul(4294967295, 5));
    say(Math.max(3, 8, -2));
    say(Math.min(3, 8, -2));
    say(Math.sumPrecise([0.1, 0.2, 0.3]));
  `, {filename: "math.js"});
  const {output} = await runProject(result);
  assert.equal(Number(output[0]), 1);
  assert.ok(Math.abs(Number(output[1]) - Math.PI / 2) < 1e-12);
  assert.deepEqual(output.slice(2, 5), ["31", "32", "-1"]);
  assert.ok(Math.abs(Number(output[5]) - Math.fround(1.337)) < 1e-12);
  assert.equal(Number(output[6]), 1.3369140625);
  assert.deepEqual(output.slice(7), ["-5", "8", "-2", "0.6"]);
});

test("optimizer preserves a value read by the following self-assignment", async () => {
  const result = await compileSource(`
    function clampByte(value) {
      value = Math.floor(value + 0.5);
      if (value < 0) return 0;
      if (value > 255) return 255;
      return value;
    }
    const buffer = [];
    buffer.length = 3;
    buffer[0] = clampByte(9);
    buffer[1] = clampByte(13);
    buffer[2] = clampByte(24);
    say(buffer[0]);
    say(buffer[1]);
    say(buffer[2]);
  `, {filename: "self-assignment.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["9", "13", "24"]);
});

test("optimizer simplifies reporters and lowers numeric self-updates to change by", async () => {
  const result = await compileSource(`
    let i = 0;
    while (!(i > 2)) {
      i = i + 1;
    }
    let flag = true;
    say(!!flag);
    i = i + 2;
    i += 3;
    i++;
    say(i);
    say((2 + 3) * 1);
  `, {filename: "optimizer.js"});

  const loop = result.ir.scripts[0].body.find(statement => (
    statement.op === "control_repeat_until"
  ));
  assert.equal(loop.inputs.CONDITION.op, "operator_gt");
  assert.equal(loop.inputs.SUBSTACK[0].op, "data_changevariableby");
  assert.equal(loop.inputs.SUBSTACK[0].inputs.VALUE.value, 1);

  const topLevelChanges = result.ir.scripts[0].body.filter(statement => (
    statement.op === "data_changevariableby"
  ));
  assert.equal(topLevelChanges.length, 1);
  assert.equal(topLevelChanges[0].inputs.VALUE.value, 6);

  const sayStatements = result.ir.scripts[0].body.filter(statement => (
    statement.op === "looks_say"
  ));
  assert.equal(sayStatements[0].inputs.MESSAGE.op, "data_variable");
  assert.equal(sayStatements[2].inputs.MESSAGE.value, 5);

  const {output} = await runProject(result);
  assert.deepEqual(output, ["true", "9", "5"]);
});

test("optimizer inlines stable single-reporter runtime getters", async () => {
  const source = `
    const values = [3, 5, 8];
    let total = 0;
    for (let index = 0; index < values.length; index++) {
      total += values[index];
    }
    say(total);
  `;
  const unoptimized = await compileSource(source, {
    filename: "inline-runtime-getters.js",
    optimize: false
  });
  const optimized = await compileSource(source, {
    filename: "inline-runtime-getters.js"
  });
  const getterNames = new Set([
    "js_array_base_get",
    "js_array_capacity_get",
    "js_array_length_get",
    "js_array_storage_get"
  ]);
  const calledProcedures = result => {
    const calls = [];
    const visit = statements => {
      for (const statement of statements ?? []) {
        if (statement.op === "procedures_call") {
          calls.push(statement.procedure?.name);
        }
        for (const input of Object.values(statement.inputs ?? {})) {
          if (Array.isArray(input)) visit(input);
        }
      }
    };
    result.ir.scripts.forEach(script => visit(script.body));
    result.ir.procedures.forEach(procedure => visit(procedure.body));
    return calls;
  };

  assert.ok(calledProcedures(unoptimized).some(name => getterNames.has(name)));
  assert.ok(!calledProcedures(optimized).some(name => getterNames.has(name)));
  const emittedCallCount = result => Object.values(mainTarget(result).blocks)
    .filter(block => block?.opcode === "procedures_call")
    .length;
  assert.ok(emittedCallCount(optimized) < emittedCallCount(unoptimized));

  const before = await runProject(unoptimized);
  const after = await runProject(optimized);
  assert.deepEqual(after.output, before.output);
  assert.deepEqual(after.output, ["16"]);
});

test("optimizer keeps calls when inlining could change evaluation", () => {
  const ir = new IRProject("inline-safety.js");
  const makeHelper = (key, warp = true) => {
    const returnVariable = ir.variable(
      `${key}:return`,
      `${key}_return`,
      {internal: true, initial: ""}
    );
    const procedure = ir.procedure(
      key,
      key,
      [{name: "value"}],
      {generated: true, warp, returnVariable}
    );
    return {procedure, returnVariable};
  };

  const repeated = makeHelper("repeated");
  const repeatedArgument = ir.argumentExpression(repeated.procedure.params[0]);
  repeated.procedure.body = [ir.setVariable(
    repeated.returnVariable,
    ir.expression("operator_add", {
      NUM1: repeatedArgument,
      NUM2: repeatedArgument
    })
  )];

  const volatile = makeHelper("volatile");
  volatile.procedure.body = [ir.setVariable(
    volatile.returnVariable,
    ir.argumentExpression(volatile.procedure.params[0])
  )];

  const yielding = makeHelper("yielding", false);
  yielding.procedure.body = [ir.setVariable(
    yielding.returnVariable,
    ir.argumentExpression(yielding.procedure.params[0])
  )];

  ir.eventScript([
    ir.call(repeated.procedure, [literal(3)]),
    ir.call(volatile.procedure, [
      ir.expression("operator_random", {
        FROM: literal(1),
        TO: literal(10)
      })
    ]),
    ir.call(yielding.procedure, [literal(4)]),
    ir.statement("looks_say", {
      MESSAGE: ir.variableExpression(repeated.returnVariable)
    }),
    ir.statement("looks_say", {
      MESSAGE: ir.variableExpression(volatile.returnVariable)
    }),
    ir.statement("looks_say", {
      MESSAGE: ir.variableExpression(yielding.returnVariable)
    })
  ]);

  optimizeIR(ir);
  const calls = ir.scripts[0].body
    .filter(statement => statement.op === "procedures_call")
    .map(statement => statement.procedure.id);
  assert.deepEqual(calls, [
    repeated.procedure.id,
    volatile.procedure.id,
    yielding.procedure.id
  ]);
});

test("optimizer reuses non-overlapping compiler temporary variables", async () => {
  const updates = Array.from(
    {length: 30},
    (_, index) => `total += true ? ${index + 1} : 0;`
  ).join("\n");
  const source = `
    let total = 0;
    ${updates}
    say(total);
  `;
  const unoptimized = await compileSource(source, {
    filename: "temporary-pool.js",
    optimize: false
  });
  const optimized = await compileSource(source, {
    filename: "temporary-pool.js"
  });
  const unoptimizedTemps = unoptimized.ir.variables.filter(variable => (
    variable.kind === "temp"
  ));
  const optimizedTemps = optimized.ir.variables.filter(variable => (
    variable.kind === "temp"
  ));

  assert.ok(unoptimizedTemps.length >= 30);
  assert.equal(optimizedTemps.length, 1);

  const {output} = await runProject(optimized);
  assert.deepEqual(output, ["465"]);
});

test("canonical charAt string-length loops use Scratch's length reporter", async () => {
  const result = await compileSource(`
    function stringLength(text) {
      let length = 0;
      while (text.charAt(length) !== "") {
        length = length + 1;
      }
      return length;
    }
    say(stringLength("rasterizer"));
    say(stringLength(""));
  `, {filename: "string-length-intrinsic.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["10", "0"]);

  const blocks = Object.values(mainTarget(result).blocks);
  assert.ok(blocks.some(block => block?.opcode === "operator_length"));
  assert.ok(!blocks.some(block => (
    block?.opcode === "procedures_call" &&
    block.mutation?.proccode.startsWith("stringLength ")
  )));
});

test("strict string equality preserves zeroes in whitespace tokenization", async () => {
  const result = await compileSource(`
    function appendArray(array, value) {
      const index = array.length;
      array[index] = value;
      array.length = index + 1;
    }
    function stringLength(text) {
      let length = 0;
      while (text.charAt(length) !== "") {
        length = length + 1;
      }
      return length;
    }
    function textSlice(text, start, end) {
      let result = "";
      let i = start;
      while (i < end) {
        result = \`\${result}\${text.charAt(i)}\`;
        i = i + 1;
      }
      return result;
    }
    function isWhitespaceCharacter(character) {
      return character === " " || character === "\\t" ||
        character === "\\n" || character === "\\r";
    }
    function tokenizeWhitespace(text) {
      const tokens = [];
      let start = -1;
      let i = 0;
      let character = "";
      const length = stringLength(text);
      while (i <= length) {
        character = i === length ? " " : text.charAt(i);
        if (isWhitespaceCharacter(character)) {
          if (start >= 0) {
            appendArray(tokens, textSlice(text, start, i));
            start = -1;
          }
        } else if (start < 0) {
          start = i;
        }
        i = i + 1;
      }
      return tokens;
    }

    say("0" === " ");
    say("0" !== " ");
    say("0" === 0);
    const tokens = tokenizeWhitespace(
      "v 0.500000 0.093750 0.687500 v -0.437500"
    );
    say(tokens.length);
    let i = 0;
    while (i < tokens.length) {
      say(tokens[i]);
      i = i + 1;
    }
  `, {filename: "strict-string-tokenizer.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, [
    "false", "true", "false", "6",
    "v", "0.500000", "0.093750", "0.687500",
    "v", "-0.437500"
  ]);
});

test("logical, nullish, optional and typeof expressions preserve JavaScript values", async () => {
  const result = await compileSource(`
    say(0 || 5);
    say("x" && 7);
    say(0 ?? 5);
    say(null ?? 5);
    const text = "a";
    say(text + 1);
    say(typeof text);
    say(null === undefined);
    let sideEffect = 0;
    null?.[sideEffect++];
    say(sideEffect);
    const zeroText = "0";
    say(zeroText ? "truthy" : "falsey");
    let assigned = 0;
    assigned ||= 4;
    assigned &&= 6;
    assigned ??= 8;
    say(assigned);
    class OptionalValue {
      plusOne(value) { return value + 1; }
    }
    const optionalValue = new OptionalValue();
    say(optionalValue?.plusOne(8));
    let callSideEffect = 0;
    null?.plusOne(callSideEffect++);
    say(callSideEffect);
  `, {filename: "expression-semantics.js"});

  const {output} = await runProject(result);
  assert.deepEqual(output, [
    "5", "7", "0", "5", "a1", "string",
    "false", "0", "truthy", "6", "9", "0"
  ]);
});

test("do while, switch fallthrough and finally preserve control-flow semantics", async () => {
  const result = await compileSource(`
    let i = 0;
    do {
      i++;
    } while (i < 3);
    say(i);

    let value = 0;
    switch (1) {
      case 1:
        value += 1;
      case 2:
        value += 2;
        break;
      default:
        value = 99;
    }
    say(value);

    try {
      say("try");
    } finally {
      say("finally");
    }
  `, {filename: "control-flow-semantics.js"});

  const {output} = await runProject(result);
  assert.deepEqual(output, ["3", "3", "try", "finally"]);
  assert.deepEqual(result.diagnostics, []);
});

test("Array push appends values and returns the new length", async () => {
  const result = await compileSource(`
    const values = [];
    say(values.push(10));
    say(values.push(20, 30));
    say(values.length);
    say(values[0]);
    say(values[1]);
    say(values[2]);
  `, {filename: "array-push.js"});

  const {output} = await runProject(result);
  assert.deepEqual(output, ["1", "3", "3", "10", "20", "30"]);
});

test("32-bit bitwise operators preserve JavaScript integer semantics", async () => {
  const result = await compileSource(`
    say(1 << 2);
    say(-1 >>> 1);
    say(-8 >> 2);
    say(5 & 3);
    say(5 | 2);
    say(5 ^ 1);
    say(~0);
    let shifted = 1;
    shifted <<= 3;
    say(shifted);
  `, {filename: "bitwise.js"});

  const {output} = await runProject(result);
  assert.deepEqual(output, [
    "4", "2147483647", "-2", "1", "7", "4", "-1", "8"
  ]);
});

test("JavaScript index 0 maps correctly to Scratch list/string index 1", async () => {
  const result = await compileSource(`
    const text = "abc";
    const values = ["zero", "one"];
    say(text[0]);
    say(text.charAt(1));
    say(values[0]);
    say(values[1]);
    delete values[0];
    say(values[0]);
    say(values[1]);
  `, {filename: "indexes.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["a", "b", "zero", "one", "", "one"]);

  const blocks = Object.values(mainTarget(result).blocks);
  assert.ok(blocks.some(block => block?.opcode === "operator_letter_of"));
  assert.ok(blocks.some(block => block?.opcode === "data_itemoflist"));
  assert.ok(blocks.some(block => block?.opcode === "data_replaceitemoflist"));
  assert.ok(!result.ir.procedures.some(procedure => (
    procedure.name.includes("obj_get") ||
    procedure.name.includes("obj_set")
  )));
});

test("arrays use indexed storage through function boundaries and capacity growth", async () => {
  const result = await compileSource(`
    function append(values, value) {
      const index = values.length;
      values[index] = value;
      values.length = index + 1;
      return index;
    }
    const values = [];
    append(values, 1);
    append(values, 2);
    append(values, 3);
    values[1] += 10;
    say(values.length);
    say(values[0]);
    say(values[1]);
    say(values[2]);
  `, {filename: "array-storage.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["3", "1", "12", "3"]);

  assert.ok(result.ir.lists.some(list => list.name === "js_array_values"));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("array_set")));
  assert.ok(!result.ir.lists.some(list => list.name === "js_heap_keys"));
  assert.ok(!result.ir.procedures.some(procedure => (
    procedure.name.includes("obj_get") ||
    procedure.name.includes("obj_set")
  )));
});

test("indexed assignments grow arrays passed through function boundaries", async () => {
  const result = await compileSource(`
    function interpolateProjected(a, b, t) {
      const result = [];
      let i = 0;
      while (i < 3) {
        result[i] = a[i] + (b[i] - a[i]) * t;
        i = i + 1;
      }
      return result;
    }
    function drawScanline(left, right) {
      say(left.length);
      say(left[0]);
      say(right[2]);
    }
    drawScanline(
      interpolateProjected([2, 4, 6], [4, 8, 10], 0.5),
      interpolateProjected([10, 20, 30], [14, 24, 34], 0.5)
    );
  `, {filename: "scanline-array-growth.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["3", "3", "32"]);
});

test("green flag resets internal array storage before each run", async () => {
  const result = await compileSource(`
    const values = [];
    values[0] = 42;
    say(values.length);
    say(values[0]);
  `, {filename: "array-restart.js"});
  const vm = new ScratchVM();
  await vm.loadProject(result.sb3);
  const output = [];
  vm.runtime.on("SAY", (_target, _type, text) => output.push(String(text)));
  const runOnce = async () => {
    vm.greenFlag();
    await new Promise(resolve => {
      const timeout = setTimeout(resolve, 1000);
      vm.runtime.once("PROJECT_RUN_STOP", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  };
  vm.start();
  await runOnce();
  const target = vm.runtime.targets.find(item => !item.isStage);
  const lengths = Object.values(target.variables).find(variable => (
    variable.name === "js_array_lengths"
  ));
  const firstLengths = [...lengths.value];
  await runOnce();
  assert.deepEqual(output, ["1", "42", "1", "42"]);
  assert.deepEqual(lengths.value, firstLengths);

  vm.stopAll();
  clearInterval(vm.runtime._steppingInterval);
  vm.runtime._steppingInterval = null;
});

test("returned fixed-shape objects keep numeric slots with computed fallback keys", async () => {
  const result = await compileSource(`
    function createTable() {
      return {red: [], blue: []};
    }
    function store(table, key, value) {
      table[key][0] = value;
      table[key].length = 1;
    }
    const table = createTable();
    store(table, "red", 12);
    store(table, "blue", 34);
    say(table.red[0]);
    say(table.blue[0]);
  `, {filename: "returned-static-object.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["12", "34"]);

  assert.deepEqual(result.ir.meta.staticObjectShapes, [{
    id: 1,
    properties: ["red", "blue"]
  }]);
  assert.ok(result.ir.procedures.some(procedure => (
    procedure.name.includes("static_obj_get")
  )));
  assert.ok(!result.ir.procedures.some(procedure => (
    procedure.name === "js_obj_get" ||
    procedure.name === "js_obj_set"
  )));
});

test("static object properties compile to direct numeric slots", async () => {
  const result = await compileSource(`
    const object = {x: 1, y: 2};
    object.x += 4;
    object.y++;
    object.z = object.x + object.y;
    say(++object.y);
    say(object.x);
    say(object.y);
    say(object.z);
    delete object.x;
    say(object.x);
  `, {filename: "static-object.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["4", "5", "4", "8", ""]);

  assert.deepEqual(result.ir.meta.staticObjectShapes, [{
    id: 1,
    properties: ["x", "y", "z"]
  }]);
  assert.ok(result.ir.lists.some(list => list.name === "js_static_values"));
  assert.ok(!result.ir.lists.some(list => list.name === "js_heap_keys"));
  assert.ok(!result.ir.procedures.some(procedure => (
    procedure.name.includes("obj_get") ||
    procedure.name.includes("obj_set") ||
    procedure.name.includes("obj_delete")
  )));
  const blocks = Object.values(mainTarget(result).blocks);
  assert.ok(blocks.some(block => block?.opcode === "data_itemoflist"));
  assert.ok(blocks.some(block => block?.opcode === "data_replaceitemoflist"));
  const emittedPropertyNames = [];
  const collectPropertyNames = value => {
    if (["x", "y", "z"].includes(value)) {
      emittedPropertyNames.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(collectPropertyNames);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(collectPropertyNames);
    }
  };
  collectPropertyNames(result.project);
  assert.deepEqual(emittedPropertyNames, []);
});

test("dynamic property names fall back to the searchable object heap", async () => {
  const result = await compileSource(`
    const key = "x";
    const object = {x: 1};
    say(object[key]);
    object[key] = 7;
    say(object.x);
  `, {filename: "dynamic-object.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["1", "7"]);

  assert.deepEqual(result.ir.meta.staticObjectShapes, []);
  assert.ok(result.ir.lists.some(list => list.name === "js_heap_keys"));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("obj_get")));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("obj_set")));
});

test("delete, with, try/catch, void and async/await lower to runtime helpers", async () => {
  const result = await compileSource(`
    let object = {x: 1};
    with (object) { x += 2; }
    say(object.x);
    delete object.x;
    say(void object.x);
    try { throw 42; } catch (error) { say(error); }
    async function plusOne(value) { return await value + 1; }
    say(plusOne(4));
  `, {filename: "control.js"});
  const {output} = await runProject(result);
  assert.deepEqual(output, ["3", "", "42", "5"]);
  assert.equal(result.ir.procedures.find(procedure => procedure.name === "plusOne").warp, false);
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("obj_delete")));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("try")));
});

test("local import/export/default export compile as one Scratch project", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "js2sb3-modules-"));
  const libraryPath = path.join(directory, "library.js");
  const entryPath = path.join(directory, "main.js");
  await fs.writeFile(libraryPath, `
    export const base = 7;
    export function add(value) { return value + base; }
    export default class Box {
      constructor(value) { this.value = value; }
      get() { return this.value; }
    }
  `);
  await fs.writeFile(entryPath, `
    import Box, {add} from "./library.js";
    import * as library from "./library.js";
    const box = new Box(add(5));
    say(box.get());
    say(library.base);
  `);
  const result = await compileFile(entryPath);
  const {output} = await runProject(result);
  assert.deepEqual(output, ["12", "7"]);
  assert.equal(result.ir.meta.modules.length, 2);
});
