import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {strFromU8, unzipSync} from "fflate";
import minilog from "minilog";
import ScratchVM from "scratch-vm";
import {compileFile, compileSource, validateProject} from "../src/index.js";

minilog.disable();

const mainTarget = result => (
  result.project.targets.find(target => !target.isStage && target.name === "main")
);

const runProject = async result => {
  const vm = new ScratchVM();
  await vm.loadProject(result.sb3);
  const output = [];
  vm.runtime.on("SAY", (_target, _type, text) => output.push(String(text)));
  vm.start();
  vm.greenFlag();
  await new Promise(resolve => {
    const timeout = setTimeout(resolve, 600);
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
    say(item.label());
    say(item.twice());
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
  assert.deepEqual(output, ["item", "12", "1", "1", "0", "2", "after"]);

  const definitions = Object.values(mainTarget(result).blocks)
    .filter(block => block?.opcode === "procedures_definition");
  assert.ok(definitions.length > 0);
  assert.ok(definitions.every(block => block.inputs.custom_block));
  assert.ok(result.ir.procedures.some(procedure => procedure.name.includes("for") && procedure.generated));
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
  assert.ok(blocks.some(block => block?.opcode === "data_deleteoflist"));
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
